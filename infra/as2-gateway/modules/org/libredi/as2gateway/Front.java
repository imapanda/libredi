// SPDX-License-Identifier: GPL-3.0-or-later
package org.libredi.as2gateway;

import java.io.BufferedInputStream;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.SequenceInputStream;
import java.net.InetAddress;
import java.net.Socket;
import java.nio.channels.Channels;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.Semaphore;
import org.openas2.OpenAS2Exception;
import org.openas2.lib.helper.BCCryptoHelper;
import org.openas2.processor.receiver.NetModule;
import org.openas2.processor.receiver.NetModuleHandler;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Stands before OpenAS2's own reader of requests (ADR 13, rule 10): a request is read whole, to a file,
 * within limits of size, time and number; OpenAS2 gets it once it is complete and there is room for it
 * in memory. What a sender announces takes nothing, and a slow sender holds a thread and a file only.
 */
final class Front {
    private static final Logger LOG = LoggerFactory.getLogger(Front.class);
    private static final int HEAD = 64 << 10;
    private static final int SILENCE_MS = 30_000;
    /** After its first 30 seconds, a request comes at 8 KiB a second at least. */
    private static final long PACE = 8 << 10;
    /** How long a complete message waits for room: partners wait for their answer longer than that. */
    private static final long ROOM_SECONDS = 120;
    /** EDI expands 3 to 30 times, an invoice of a thousand equal lines 130: no message more than this. */
    private static final int EXPANDS = 200;
    private static final long CHECK_SPACE = 8L << 20;

    private final Path folder;
    private final long largest;
    private final boolean expands;
    private final long reserve;
    private final Semaphore connections = new Semaphore(Integer.getInteger("as2.connections", 256));

    /** Requests of {@code largest} bytes at most, kept in {@code folder} while they come in. */
    Front(Path folder, long largest, boolean expands) throws OpenAS2Exception {
        this.folder = folder;
        this.largest = largest;
        this.expands = expands;
        this.reserve = Long.getLong("as2.min_free_bytes", 4 * largest);
        Room.check(largest);
        try {
            Files.createDirectories(folder);
        } catch (IOException e) {
            throw new OpenAS2Exception("The folder of the incoming requests cannot be made: " + folder, e);
        }
    }

    void handle(NetModule owner, Socket socket, NetModuleHandler next) {
        if (!connections.tryAcquire()) {
            answer(socket, new Refusal(503, "Service Unavailable", "as many connections as there can be"));
            return;
        }
        try {
            receive(owner, socket, next);
        } catch (Refusal refusal) {
            LOG.warn("A request from {} was refused with {}: {}", socket.getInetAddress(), refusal.status, refusal.getMessage());
            answer(socket, refusal);
        } catch (IOException e) {
            LOG.info("A request from {} stopped before its end: {}", socket.getInetAddress(), e.getMessage());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } finally {
            connections.release();
        }
    }

    private void receive(NetModule owner, Socket socket, NetModuleHandler next) throws IOException, InterruptedException {
        socket.setSoLinger(false, 0);
        socket.setSoTimeout(SILENCE_MS);
        Clock clock = new Clock();
        InputStream in = new BufferedInputStream(socket.getInputStream(), HEAD);
        Head head = new Head(in, clock);
        if (!head.chunked && head.length < 0) { // the health check, or a request OpenAS2 refuses
            next.handle(owner, new Replay(socket, new ByteArrayInputStream(head.bytes(-1))));
            return;
        }
        checkSize(head.length);
        checkSpace();
        if (head.waits) {
            socket.getOutputStream().write("HTTP/1.1 100 Continue\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
        }
        // The file has no name once it is open: a gateway that is killed leaves nothing behind.
        try (FileChannel file = FileChannel.open(folder.resolve("." + UUID.randomUUID()), StandardOpenOption.CREATE_NEW,
                StandardOpenOption.READ, StandardOpenOption.WRITE, StandardOpenOption.DELETE_ON_CLOSE)) {
            OutputStream out = Channels.newOutputStream(file);
            long size = head.chunked ? chunks(in, out, clock) : copy(in, out, head.length, clock);
            file.position(0);
            long content = expands ? Math.min(largest, Math.max(1 << 20, size * EXPANDS)) : size;
            int room = Room.RECEIVING.take(content, ROOM_SECONDS);
            if (room == 0) {
                throw new Refusal(503, "Service Unavailable", "no room in memory for it in time");
            }
            BCCryptoHelper.EXPANDS_TO.set(content);
            try {
                next.handle(owner, new Replay(socket,
                        new SequenceInputStream(new ByteArrayInputStream(head.bytes(size)), Channels.newInputStream(file))));
            } finally {
                BCCryptoHelper.EXPANDS_TO.remove();
                Room.RECEIVING.give(room);
            }
        }
    }

    private void checkSize(long size) throws Refusal {
        if (size > largest) {
            throw new Refusal(413, "Request Entity Too Large", "more than " + largest + " bytes");
        }
    }

    /** A disk that is nearly full takes no more: the partner sends again later, as nothing was refused for good. */
    private void checkSpace() throws IOException {
        if (Files.getFileStore(folder).getUsableSpace() < reserve) {
            throw new Refusal(503, "Service Unavailable", "less than " + reserve + " bytes are free on the disk");
        }
    }

    private long copy(InputStream in, OutputStream out, long size, Clock clock) throws IOException {
        byte[] buffer = new byte[(int) Math.min(size, 64 << 10)];
        for (long left = size; left > 0;) {
            int read = in.read(buffer, 0, (int) Math.min(buffer.length, left));
            if (read < 0) {
                throw new IOException("the connection ended");
            }
            try {
                out.write(buffer, 0, read);
            } catch (IOException e) {
                throw new Refusal(503, "Service Unavailable", "it cannot be written: " + e.getMessage());
            }
            left -= read;
            if (clock.came(read)) {
                checkSpace();
            }
        }
        return size;
    }

    private long chunks(InputStream in, OutputStream out, Clock clock) throws IOException {
        long total = 0;
        while (true) {
            String size = line(in, 1 << 10, clock).split(";", 2)[0].trim();
            if (!size.matches("[0-9a-fA-F]{1,8}")) {
                throw new Refusal(400, "Bad Request", "a chunk without a size");
            }
            long chunk = Long.parseLong(size, 16);
            if (chunk == 0) {
                for (int trailers = 0, length; (length = line(in, HEAD, clock).length()) > 0;) {
                    trailers += length;
                    if (trailers > HEAD) {
                        throw new Refusal(431, "Request Header Fields Too Large", "trailers of more than " + HEAD + " bytes");
                    }
                }
                return total;
            }
            total += chunk;
            checkSize(total);
            copy(in, out, chunk, clock);
            if (!line(in, 2, clock).isEmpty()) {
                throw new Refusal(400, "Bad Request", "a chunk longer than its size");
            }
        }
    }

    private static String line(InputStream in, int most, Clock clock) throws IOException {
        StringBuilder text = new StringBuilder();
        for (int b; (b = in.read()) != '\n';) {
            if (b < 0) {
                throw new IOException("the connection ended");
            }
            if (text.length() > most) {
                throw new Refusal(431, "Request Header Fields Too Large", "a line of more than " + most + " bytes");
            }
            text.append((char) b);
            clock.came(1);
        }
        return text.length() > 0 && text.charAt(text.length() - 1) == '\r' ? text.substring(0, text.length() - 1) : text.toString();
    }

    private static void answer(Socket socket, Refusal refusal) {
        try {
            String later = refusal.status == 503 ? "Retry-After: 60\r\n" : "";
            socket.getOutputStream().write(("HTTP/1.1 " + refusal.status + " " + refusal.reason + "\r\n" + later
                    + "Content-Length: 0\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
            // A connection closed on what was still coming would lose the answer.
            socket.shutdownOutput();
            socket.setSoTimeout(500);
            byte[] buffer = new byte[64 << 10];
            long end = System.nanoTime() + 2_000_000_000L;
            while (System.nanoTime() < end && socket.getInputStream().read(buffer) >= 0) {
                continue;
            }
        } catch (IOException e) {
            LOG.debug("The refusal could not be sent", e);
        }
    }

    /** The request line and the headers, as they came but for what says how long the body is. */
    private static final class Head {
        private final StringBuilder kept = new StringBuilder();
        private final boolean chunked;
        private final boolean waits;
        private final long length;

        Head(InputStream in, Clock clock) throws IOException {
            String encoding = null;
            String size = null;
            boolean expect = false;
            boolean dropped = false;
            int all = 0;
            for (String line; !(line = line(in, HEAD, clock)).isEmpty();) {
                all += line.length() + 2;
                if (all > HEAD) {
                    throw new Refusal(431, "Request Header Fields Too Large", "headers of more than " + HEAD + " bytes");
                }
                boolean continued = line.charAt(0) == ' ' || line.charAt(0) == '\t';
                int colon = line.indexOf(':');
                String name = continued || colon < 0 ? "" : line.substring(0, colon).trim().toLowerCase(Locale.ROOT);
                String value = colon < 0 ? "" : line.substring(colon + 1).trim();
                switch (name) {
                    case "content-length" -> {
                        if (size != null && !size.equals(value)) {
                            throw new Refusal(400, "Bad Request", "two lengths");
                        }
                        size = value;
                    }
                    case "transfer-encoding" -> encoding = encoding == null ? value : encoding + "," + value;
                    case "expect" -> expect = value.equalsIgnoreCase("100-continue");
                    default -> {
                        if (!(continued && dropped)) {
                            kept.append(line).append("\r\n");
                        }
                    }
                }
                dropped = continued ? dropped : name.equals("content-length") || name.equals("transfer-encoding") || name.equals("expect");
            }
            if (encoding != null && (size != null || !encoding.equalsIgnoreCase("chunked"))) {
                throw new Refusal(400, "Bad Request", "a length said in two ways, or an unknown encoding");
            }
            if (size != null && !size.matches("[0-9]{1,18}")) {
                throw new Refusal(400, "Bad Request", "a length that is no number");
            }
            chunked = encoding != null;
            waits = expect;
            length = size == null ? -1 : Long.parseLong(size);
        }

        byte[] bytes(long size) {
            return (kept + (size < 0 ? "" : "Content-Length: " + size + "\r\n") + "\r\n").getBytes(StandardCharsets.ISO_8859_1);
        }
    }

    /** What came in, and since when. */
    private static final class Clock {
        private final long began = System.nanoTime();
        private long came;

        /** Counts bytes; true every few megabytes, to look at the disk. */
        boolean came(int bytes) throws Refusal {
            long before = came;
            came += bytes;
            long seconds = (System.nanoTime() - began) / 1_000_000_000L;
            if (seconds > SILENCE_MS / 1000 && came / seconds < PACE) {
                throw new Refusal(408, "Request Time-out", "it comes too slowly");
            }
            return came / CHECK_SPACE != before / CHECK_SPACE;
        }
    }

    private static final class Refusal extends IOException {
        private final int status;
        private final String reason;

        Refusal(int status, String reason, String why) {
            super(why);
            this.status = status;
            this.reason = reason;
        }
    }

    /** The partner's connection, whose request is read from where it was kept. */
    private static final class Replay extends Socket {
        private final Socket socket;
        private final InputStream request;

        Replay(Socket socket, InputStream request) {
            this.socket = socket;
            this.request = request;
        }

        @Override
        public InputStream getInputStream() {
            return request;
        }

        @Override
        public OutputStream getOutputStream() throws IOException {
            return socket.getOutputStream();
        }

        @Override
        public InetAddress getInetAddress() {
            return socket.getInetAddress();
        }

        @Override
        public int getPort() {
            return socket.getPort();
        }

        @Override
        public InetAddress getLocalAddress() {
            return socket.getLocalAddress();
        }

        @Override
        public int getLocalPort() {
            return socket.getLocalPort();
        }

        @Override
        public synchronized void close() throws IOException {
            socket.close();
        }
    }
}

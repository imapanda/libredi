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
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Semaphore;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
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
    private static final int LINE = 8 << 10;
    private static final int SILENCE_MS = 30_000;
    /** After its first 30 seconds, the content of a request comes at 32 KiB a second at least. */
    private static final long PACE = 32 << 10;
    /** How long a complete message waits for room: partners wait for their answer longer than that. */
    private static final long ROOM_SECONDS = 120;
    /** EDI expands 3 to 30 times, an invoice of a thousand equal lines 130: no message more than this. */
    private static final int EXPANDS = 200;
    private static final long CHECK_SPACE = 1L << 20;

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
        boolean ours = socket.getInetAddress().isLoopbackAddress(); // the health check is never one too many
        if (!ours && !connections.tryAcquire()) {
            answer(socket, 503, "Service Unavailable", false);
            return;
        }
        try {
            receive(owner, socket, next);
        } catch (Refusal refusal) {
            LOG.warn("A request from {} was refused with {}: {}", socket.getInetAddress(), refusal.status, refusal.getMessage());
            answer(socket, refusal.status, refusal.reason, true);
        } catch (IOException e) {
            LOG.info("A request from {} stopped before its end: {}", socket.getInetAddress(), e.getMessage());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } finally {
            if (!ours) {
                connections.release();
            }
        }
    }

    private void receive(NetModule owner, Socket socket, NetModuleHandler next) throws IOException, InterruptedException {
        socket.setSoLinger(false, 0);
        socket.setSoTimeout(SILENCE_MS);
        Clock clock = new Clock();
        InputStream in = new BufferedInputStream(socket.getInputStream(), HEAD);
        Head head = new Head(in, clock);
        if (head.health) {
            answer(socket, 200, "OK", false);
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
            try {
                Shape.body(head.one("Content-Type"), head.one("Content-Transfer-Encoding"), Channels.newInputStream(file));
            } catch (IOException e) {
                throw new Refusal(400, "Bad Request", e.getMessage());
            }
            file.position(0);
            // A receipt does not expand, and has parts in its parts: each takes far more than its size.
            long content = expands ? Math.min(largest, Math.max(1 << 20, size * EXPANDS)) : 10 * size;
            int room = Room.RECEIVING.take(content, ROOM_SECONDS);
            if (room == 0) {
                throw new Refusal(503, "Service Unavailable", "no room in memory for it in time");
            }
            BCCryptoHelper.EXPANDS_TO.set(content);
            BCCryptoHelper.LOOK_AT.set(Shape::entity);
            try {
                next.handle(owner, new Replay(socket,
                        new SequenceInputStream(new ByteArrayInputStream(head.bytes(size)), Exchange.inPieces(Channels.newInputStream(file)))));
            } finally {
                BCCryptoHelper.EXPANDS_TO.remove();
                BCCryptoHelper.LOOK_AT.remove();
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
            String size = line(in, 64, clock).split(";", 2)[0].trim();
            if (!size.matches("[0-9a-fA-F]{1,8}")) {
                throw new Refusal(400, "Bad Request", "a chunk without a size");
            }
            long chunk = Long.parseLong(size, 16);
            if (chunk == 0) {
                for (int trailers = 0, length; (length = line(in, LINE, clock).length()) > 0;) {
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
            if (!line(in, 0, clock).isEmpty()) {
                throw new Refusal(400, "Bad Request", "a chunk longer than its size");
            }
        }
    }

    /**
     * A line, which CRLF ends. Any other control character than a tab is refused, a CR or an LF on its own
     * before all: OpenAS2 takes them for the end of a line, and would read another request than this one.
     */
    private static String line(InputStream in, int most, Clock clock) throws IOException {
        StringBuilder text = new StringBuilder();
        while (true) {
            int b = in.read();
            clock.look();
            if (b == '\r') {
                if (in.read() == '\n') {
                    return text.toString();
                }
                throw new Refusal(400, "Bad Request", "a CR in a line");
            }
            if (b < 0) {
                throw new IOException("the connection ended");
            }
            if (b < ' ' && b != '\t' || b == 0x7F) {
                throw new Refusal(400, "Bad Request", "a control character in a line");
            }
            if (text.length() == most) {
                throw new Refusal(431, "Request Header Fields Too Large", "a line of more than " + most + " bytes");
            }
            text.append((char) b);
        }
    }

    /** Answers without a body; {@code heard}: a connection closed on what is still coming would lose the answer. */
    private static void answer(Socket socket, int status, String reason, boolean heard) {
        try {
            socket.setSoLinger(false, 0);
            String later = status == 503 ? "Retry-After: 60\r\n" : "";
            socket.getOutputStream().write(("HTTP/1.1 " + status + " " + reason + "\r\n" + later
                    + "Content-Length: 0\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
            socket.shutdownOutput();
            if (!heard) {
                return;
            }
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

    /** The request line and the headers, of which OpenAS2 gets a copy that can be read in one way only. */
    private static final class Head {
        private static final Pattern REQUEST = Pattern.compile("(GET|HEAD|POST) ([!-~]+) HTTP/1\\.[01]");
        private static final Pattern NAME = Pattern.compile("[!#$%&'*+.^_`|~0-9A-Za-z-]+");
        private final String request;
        private final List<String[]> headers = new ArrayList<>();
        private final boolean health;
        private final boolean chunked;
        private final boolean waits;
        private final long length;

        Head(InputStream in, Clock clock) throws IOException {
            request = line(in, LINE, clock);
            Matcher asked = REQUEST.matcher(request);
            if (!asked.matches()) {
                throw new Refusal(400, "Bad Request", "no request of HTTP/1");
            }
            int all = request.length();
            for (String line; !(line = line(in, LINE, clock)).isEmpty();) {
                all += line.length();
                if (all > HEAD) {
                    throw new Refusal(431, "Request Header Fields Too Large", "headers of more than " + HEAD + " bytes");
                }
                int colon = line.indexOf(':');
                if ((line.charAt(0) == ' ' || line.charAt(0) == '\t') && !headers.isEmpty()) {
                    headers.get(headers.size() - 1)[1] += " " + line.trim(); // folded
                } else if (colon > 0 && NAME.matcher(line.substring(0, colon)).matches()) {
                    headers.add(new String[] {line.substring(0, colon), line.substring(colon + 1).trim()});
                } else {
                    throw new Refusal(400, "Bad Request", "a line that is no header");
                }
            }
            String size = one("Content-Length");
            String encoding = one("Transfer-Encoding");
            health = !asked.group(1).equals("POST") && asked.group(2).equals("/healthcheck");
            chunked = encoding != null;
            waits = "100-continue".equalsIgnoreCase(one("Expect"));
            length = size != null && size.matches("[0-9]{1,18}") ? Long.parseLong(size) : -1;
            if (health) {
                return;
            }
            if (!asked.group(1).equals("POST")) {
                throw new Refusal(405, "Method Not Allowed", "no POST");
            }
            if (chunked ? size != null || !encoding.equalsIgnoreCase("chunked") : size != null && length < 0) {
                throw new Refusal(400, "Bad Request", "a length that says nothing, or says it twice");
            }
            if (!chunked && size == null) {
                throw new Refusal(411, "Length Required", "no length");
            }
            // OpenAS2 takes the first of several: some stations send a name with and without its quotes.
            if (!has("AS2-From") || !has("AS2-To")) {
                throw new Refusal(400, "Bad Request", "no message of AS2: it does not say from whom, or to whom");
            }
        }

        private boolean has(String name) {
            return headers.stream().anyMatch(header -> header[0].equalsIgnoreCase(name));
        }

        /** The value of a header that may be there once, or twice with the same value. */
        private String one(String name) throws Refusal {
            String value = null;
            for (String[] header : headers) {
                if (header[0].equalsIgnoreCase(name)) {
                    if (value != null && !value.equals(header[1])) {
                        throw new Refusal(400, "Bad Request", "two values of " + name);
                    }
                    value = header[1];
                }
            }
            return value;
        }

        /** The request with the length its body turned out to have. */
        byte[] bytes(long size) {
            StringBuilder text = new StringBuilder(request).append("\r\nContent-Length: ").append(size).append("\r\n");
            for (String[] header : headers) {
                if (!NOT_KEPT.contains(header[0].toLowerCase(Locale.ROOT))) {
                    text.append(header[0]).append(": ").append(header[1]).append("\r\n");
                }
            }
            return text.append("\r\n").toString().getBytes(StandardCharsets.ISO_8859_1);
        }

        private static final Set<String> NOT_KEPT = Set.of("content-length", "transfer-encoding", "trailer", "expect", "connection");
    }

    /** How much of the content came in, and since when: what frames it does not count. */
    private static final class Clock {
        private final long began = System.nanoTime();
        private long came;

        /** Counts content; true every megabyte, to look at the disk. */
        boolean came(int bytes) throws Refusal {
            long before = came;
            came += bytes;
            look();
            return came / CHECK_SPACE != before / CHECK_SPACE;
        }

        void look() throws Refusal {
            long seconds = (System.nanoTime() - began) / 1_000_000_000L;
            if (seconds > SILENCE_MS / 1000 && came / seconds < PACE) {
                throw new Refusal(408, "Request Time-out", "it comes too slowly");
            }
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

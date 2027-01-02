// SPDX-License-Identifier: GPL-3.0-or-later
package org.libredi.as2gateway;

import jakarta.mail.internet.ContentType;
import jakarta.mail.internet.ParseException;
import java.io.BufferedInputStream;
import java.io.ByteArrayInputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * Looks at how a content is made, without keeping it, before OpenAS2 reads it into memory: thousands of
 * tiny parts, headers or elements take many times their size there, which {@link Room} cannot know. A
 * message of AS2 has two parts, a signature of a few kilobytes, and elements of a thousand bytes.
 */
final class Shape {
    private static final int HEADERS = 64 << 10;
    private static final int PARTS = 20;
    private static final long SIGNATURE = 1 << 20;

    private Shape() {
    }

    /** What was decrypted or uncompressed: its headers, then its body. Returned as it is. */
    static byte[] entity(byte[] content) {
        try {
            InputStream in = new ByteArrayInputStream(content);
            String headers = headers(in, true);
            body(header(headers, "content-type"), header(headers, "content-transfer-encoding"), in);
            return content;
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }

    static void body(String type, String encoding, InputStream in) throws IOException {
        String kind = type == null ? "" : type.toLowerCase(Locale.ROOT).trim();
        InputStream bytes = encoding != null && encoding.trim().equalsIgnoreCase("base64") ? Base64.getMimeDecoder().wrap(in) : in;
        if (kind.startsWith("multipart/")) {
            parts(type, in);
        } else if (kind.startsWith("application/pkcs7-mime") || kind.startsWith("application/x-pkcs7-mime")) {
            elements(new BufferedInputStream(bytes, 64 << 10));
        }
    }

    private static void parts(String type, InputStream raw) throws IOException {
        String boundary;
        try { // read as OpenAS2 reads it
            boundary = new ContentType(type).getParameter("boundary");
        } catch (ParseException e) {
            throw new IOException("a Content-Type that cannot be read");
        }
        if (boundary == null || boundary.isEmpty()) {
            throw new IOException("a multipart without a boundary");
        }
        byte[] mark = ("--" + boundary).getBytes(StandardCharsets.ISO_8859_1);
        InputStream in = new BufferedInputStream(raw, 64 << 10);
        boolean signature = false;
        long size = 0;
        int seen = 0;
        int parts = 0;
        for (int b; (b = in.read()) >= 0;) {
            if (signature && ++size > SIGNATURE) {
                throw new IOException("a signature of more than " + SIGNATURE + " bytes");
            }
            seen = b == mark[seen] ? seen + 1 : b == mark[0] ? 1 : 0;
            if (seen == mark.length) {
                String headers = headers(in, false); // with what is left of the line of the boundary
                parts += 1 + headers.split(Pattern.quote("--" + boundary), -1).length - 1;
                if (parts > PARTS) {
                    throw new IOException("a multipart of more than " + PARTS + " parts");
                }
                String kind = header(headers, "content-type");
                signature = kind != null && kind.toLowerCase(Locale.ROOT).contains("pkcs7-signature");
                size = 0;
                seen = 0;
            }
        }
    }

    /** ASN.1, in BER or DER: what holds others is gone into, what holds none is passed over. */
    private static void elements(InputStream in) throws IOException {
        long read = 0;
        long elements = 0;
        int depth = 0;
        try {
            for (int tag; (tag = in.read()) >= 0;) {
                if (++elements > 4096 + read / 128) {
                    throw new IOException("more elements than a message has");
                }
                read++;
                if ((tag & 0x1F) == 0x1F) {
                    do {
                        read++;
                    } while ((next(in) & 0x80) != 0);
                }
                long length = next(in);
                read++;
                if (length > 0x80) {
                    int bytes = (int) length & 0x7F;
                    length = 0;
                    for (int i = 0; i < bytes; i++) {
                        length = length << 8 | next(in);
                        if (length > Integer.MAX_VALUE) {
                            return; // no message: OpenAS2 says so
                        }
                    }
                    read += bytes;
                }
                if ((tag & 0x20) != 0) {
                    if (++depth > 64) {
                        throw new IOException("elements of more than 64 levels");
                    }
                } else {
                    depth = 0;
                    in.skipNBytes(length == 0x80 ? 0 : length);
                    read += length;
                }
            }
        } catch (EOFException e) {
            return; // cut short: OpenAS2 says so
        }
    }

    private static int next(InputStream in) throws IOException {
        int b = in.read();
        if (b < 0) {
            throw new EOFException();
        }
        return b;
    }

    /**
     * The lines up to the first empty one; {@code starts}: the first may be empty. A CR on its own is
     * refused, which the library OpenAS2 reads with takes for the end of a line.
     */
    private static String headers(InputStream in, boolean starts) throws IOException {
        StringBuilder text = new StringBuilder();
        boolean empty = starts;
        for (int b; (b = in.read()) >= 0;) {
            boolean ends = b == '\n';
            if (b == '\r') {
                b = in.read();
                if (b != '\n') {
                    throw new IOException("a CR in a header");
                }
                ends = true;
            }
            if (ends && empty) {
                return text.toString();
            }
            empty = ends;
            text.append((char) b);
            if (text.length() > HEADERS) {
                throw new IOException("headers of more than " + HEADERS + " bytes");
            }
        }
        return text.toString();
    }

    private static String header(String headers, String name) {
        for (String line : headers.replaceAll("\n[ \t]+", " ").split("\n")) {
            int colon = line.indexOf(':');
            if (colon > 0 && line.substring(0, colon).trim().equalsIgnoreCase(name)) {
                return line.substring(colon + 1).trim();
            }
        }
        return null;
    }
}

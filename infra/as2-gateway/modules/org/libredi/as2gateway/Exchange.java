// SPDX-License-Identifier: GPL-3.0-or-later
package org.libredi.as2gateway;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.channels.Channels;
import java.nio.channels.FileChannel;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.util.Map;
import java.util.UUID;

/**
 * The files the gateway leaves for the connectors, in the folder they share. A file appears whole or
 * not at all; one that is to last is on the disk, its name included, when a method returns.
 */
final class Exchange {
    private static final ObjectMapper JSON = new ObjectMapper();

    private Exchange() {
    }

    /** Writes what the writer gives under a hidden name, then renames it; on the disk when it is to last. */
    static void write(Path file, boolean lasting, Writer writer) throws IOException {
        Path folder = file.getParent();
        Files.createDirectories(folder);
        Path temporary = folder.resolve("." + UUID.randomUUID());
        try {
            try (FileChannel channel = FileChannel.open(temporary, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE)) {
                OutputStream out = Channels.newOutputStream(channel);
                writer.writeTo(out);
                out.flush();
                if (lasting) {
                    channel.force(true);
                }
            }
            Files.move(temporary, file, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        } finally {
            Files.deleteIfExists(temporary);
        }
        if (lasting) {
            try (FileChannel names = FileChannel.open(folder, StandardOpenOption.READ)) {
                names.force(true);
            }
        }
    }

    static void writeJson(Path file, Map<String, Object> fields, boolean lasting) throws IOException {
        byte[] text = JSON.writeValueAsBytes(fields);
        write(file, lasting, out -> out.write(text));
    }

    /** The fields of a file written by {@link #writeJson}. */
    @SuppressWarnings("unchecked")
    static Map<String, Object> readJson(Path file) throws IOException {
        try (InputStream in = Files.newInputStream(file)) {
            return JSON.readValue(in, Map.class);
        }
    }

    interface Writer {
        void writeTo(OutputStream out) throws IOException;
    }
}

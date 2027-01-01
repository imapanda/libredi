// SPDX-License-Identifier: GPL-3.0-or-later
package org.libredi.as2gateway;

import java.io.File;
import java.io.IOException;
import java.io.ObjectOutputStream;
import java.nio.file.Path;
import java.util.Date;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import org.openas2.OpenAS2Exception;
import org.openas2.WrappedException;
import org.openas2.message.Message;
import org.openas2.processor.resender.DirectoryResenderModule;
import org.openas2.processor.resender.ResenderModule;
import org.openas2.processor.sender.SenderModule;
import org.openas2.util.DateUtil;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The messages to send a second time and the receipts to send, kept on the disk. OpenAS2 takes them one
 * after the other, so that one partner that does not answer holds all the others back: here sixteen at once.
 */
public class ResendModule extends DirectoryResenderModule {
    /** An option of {@code DO_RESEND}: now, instead of after the delay. */
    static final String NOW = "now";
    private static final Logger LOG = LoggerFactory.getLogger(ResendModule.class);
    private final Set<String> taken = ConcurrentHashMap.newKeySet();
    private ThreadPoolExecutor senders;

    @Override
    public void handle(String action, Message msg, Map<String, Object> options) throws OpenAS2Exception {
        boolean now = options.remove(NOW) != null;
        Object method = options.getOrDefault(ResenderModule.OPTION_RESEND_METHOD, SenderModule.DO_SEND);
        long due = System.currentTimeMillis() + (now ? 0 : getParameterInt(PARAM_RESEND_DELAY, true) * 1000L);
        Path file = Path.of(getResendDirectory(), DateUtil.formatDate("MM-dd-yy-HH-mm-ss", new Date(due)) + "." + UUID.randomUUID());
        msg.setIsResend(true); // OpenAS2 keeps the files of the message
        try { // whole or not at all: OpenAS2 writes it under the name it looks for
            Exchange.write(file, true, out -> {
                ObjectOutputStream objects = new ObjectOutputStream(out);
                objects.writeObject(method);
                objects.writeObject(String.valueOf(options.get(ResenderModule.OPTION_RETRIES)));
                objects.writeObject(msg);
                objects.flush();
            });
        } catch (IOException e) {
            throw new WrappedException(e);
        }
        if (now) {
            submit(file.toFile());
        }
    }

    @Override
    public void doStart() throws OpenAS2Exception {
        senders = new ThreadPoolExecutor(16, 16, 1, TimeUnit.MINUTES, new LinkedBlockingQueue<>());
        senders.allowCoreThreadTimeOut(true);
        super.doStart();
    }

    @Override
    public void resend() {
        try {
            scanDirectory().forEach(this::submit);
        } catch (OpenAS2Exception | IOException | RuntimeException e) {
            LOG.error("The messages to send again could not be looked at, tried again: {}", e.toString(), e);
        }
    }

    private void submit(File file) {
        ThreadPoolExecutor pool = senders;
        if (pool == null || pool.isShutdown() || !taken.add(file.getName())) {
            return; // at the next start, or sent by another thread
        }
        pool.execute(() -> {
            try {
                int room = 0;
                while (room == 0) {
                    if (isStopping() || !file.exists()) {
                        return;
                    }
                    room = Room.SENDING.take(file.length(), 1);
                }
                try {
                    processFile(file);
                } finally {
                    Room.SENDING.give(room);
                }
            } catch (OpenAS2Exception | RuntimeException e) {
                LOG.error("A message could not be sent again: {}", e.toString(), e);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            } finally {
                taken.remove(file.getName());
            }
        });
    }

    @Override
    protected boolean isTimeToSend(File file) {
        return !file.getName().startsWith(".") && super.isTimeToSend(file);
    }

    @Override
    public boolean awaitIdle(long timeoutMillis) throws InterruptedException {
        long end = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMillis);
        if (!super.awaitIdle(timeoutMillis)) {
            return false;
        }
        senders.shutdown();
        return senders.awaitTermination(Math.max(0, end - System.nanoTime()), TimeUnit.NANOSECONDS);
    }
}

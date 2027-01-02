// SPDX-License-Identifier: GPL-3.0-or-later
package org.libredi.as2gateway;

import java.io.File;
import java.io.IOException;
import java.io.ObjectOutputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Date;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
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
 * after the other, so that one partner that does not answer holds all the others back: here sixteen of each
 * at once. A receipt is tried ten times in four hours: the partner was told to wait for it.
 */
public class ResendModule extends DirectoryResenderModule {
    /** An option of {@code DO_RESEND}: now, instead of after the delay. */
    static final String NOW = "now";
    /** How many times a receipt is sent; OpenAS2 counts the tries up to one. */
    static final int RECEIPTS = 9;
    private static final String RECEIPT = "receipt";
    private static final Logger LOG = LoggerFactory.getLogger(ResendModule.class);
    private final Set<String> taken = ConcurrentHashMap.newKeySet();
    private final ThreadPoolExecutor messages = sixteen();
    private final ThreadPoolExecutor receipts = sixteen();

    @Override
    public void handle(String action, Message msg, Map<String, Object> options) throws OpenAS2Exception {
        boolean now = options.remove(NOW) != null;
        Object method = options.getOrDefault(ResenderModule.OPTION_RESEND_METHOD, SenderModule.DO_SEND);
        int retries = Integer.parseInt(String.valueOf(options.get(ResenderModule.OPTION_RETRIES)));
        boolean receipt = SenderModule.DO_SENDMDN.equals(method);
        long delay = getParameterInt(PARAM_RESEND_DELAY, true) * 1000L << (receipt ? Math.max(0, retries + RECEIPTS - 1) : 0);
        // The names say which are receipts, and which delivery a message is.
        String name = receipt ? RECEIPT : String.valueOf(msg.getAttribute("delivery"));
        Path file = Path.of(getResendDirectory(), DateUtil.formatDate("MM-dd-yy-HH-mm-ss",
                new Date(System.currentTimeMillis() + (now ? 0 : delay))) + "." + name + "." + UUID.randomUUID());
        msg.setIsResend(true); // OpenAS2 keeps the files of the message
        try { // whole or not at all: OpenAS2 writes it under the name it looks for
            Exchange.write(file, true, out -> {
                ObjectOutputStream objects = new ObjectOutputStream(out);
                objects.writeObject(method);
                objects.writeObject(String.valueOf(retries));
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

    private static ThreadPoolExecutor sixteen() {
        ThreadPoolExecutor pool = new ThreadPoolExecutor(16, 16, 1, TimeUnit.MINUTES, new LinkedBlockingQueue<>());
        pool.allowCoreThreadTimeOut(true);
        return pool;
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
        boolean receipt = file.getName().contains("." + RECEIPT + ".");
        if (!taken.add(file.getName())) {
            return; // sent by another thread
        }
        try {
            (receipt ? receipts : messages).execute(() -> send(file, receipt));
        } catch (RejectedExecutionException e) { // the gateway stops: at its next start
            taken.remove(file.getName());
        }
    }

    private void send(File file, boolean receipt) {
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
            } catch (OpenAS2Exception | RuntimeException e) {
                LOG.error("A message could not be sent again: {}", e.toString(), e);
                Files.deleteIfExists(file.toPath()); // or it would be sent every time the folder is looked at
            } finally {
                Room.SENDING.give(room);
            }
            if (!receipt) {
                Deliveries.current().settleResent(file.getName().split("\\.")[1]);
            }
        } catch (IOException e) {
            LOG.error("The queue of what is sent again cannot be read: {}", e.toString());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } finally {
            taken.remove(file.getName());
        }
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
        messages.shutdown();
        receipts.shutdown();
        return messages.awaitTermination(Math.max(0, end - System.nanoTime()), TimeUnit.NANOSECONDS)
                && receipts.awaitTermination(Math.max(0, end - System.nanoTime()), TimeUnit.NANOSECONDS);
    }
}

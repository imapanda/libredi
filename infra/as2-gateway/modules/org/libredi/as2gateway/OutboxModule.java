// SPDX-License-Identifier: GPL-3.0-or-later
package org.libredi.as2gateway;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.nio.file.Path;
import java.util.Map;
import org.openas2.OpenAS2Exception;
import org.openas2.Session;
import org.openas2.message.Message;
import org.openas2.processor.receiver.AS2DirectoryPollingModule;
import org.openas2.util.Logging;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Takes the files of one endpoint, {@code <delivery>|<file name>}, each once there is room for it in
 * memory, and sees that each has an outcome once OpenAS2 is done with it.
 */
public class OutboxModule extends AS2DirectoryPollingModule {
    private static final Logger LOG = LoggerFactory.getLogger(OutboxModule.class);
    /** Why the file this thread handles was not sent, as OpenAS2 says it in its log only. */
    private final ThreadLocal<String> why = new ThreadLocal<>();
    private Path folder;

    @Override
    public void init(Session session, Map<String, String> options) throws OpenAS2Exception {
        super.init(session, options);
        folder = Path.of(getOutboxDir());
    }

    @Override
    public void doStart() throws OpenAS2Exception {
        Deliveries.current().polls(folder, true);
        super.doStart();
    }

    @Override
    public void doStop() throws OpenAS2Exception {
        Deliveries.current().polls(folder, false);
        super.doStop();
    }

    @Override
    protected void processFile(File file) throws OpenAS2Exception {
        try {
            super.processFile(file);
        } catch (OpenAS2Exception e) {
            why.set(Logging.getExceptionMsg(e));
            throw e;
        }
    }

    @Override
    protected Message processDocument(File file, String name) throws OpenAS2Exception, FileNotFoundException {
        Message message = super.processDocument(file, name);
        why.set(message == null ? null : message.getLogMsg());
        return message;
    }

    @Override
    protected void processSingleFile(File file, String key) {
        Deliveries deliveries = Deliveries.current();
        String delivery = file.getName().split("\\|", 2)[0];
        try {
            if (!file.getName().matches(Deliveries.NAME + "\\|.+")) {
                deliveries.refuse(file.toPath(), "its name is not <delivery>|<file name>");
                return;
            }
            int room = 0;
            while (room == 0) {
                if (isStopping()) {
                    return; // it stays in the outbox, for the next start
                }
                room = Room.SENDING.take(file.length(), 1);
            }
            try {
                deliveries.open(delivery, folder.getFileName().toString());
                try {
                    super.processSingleFile(file, key);
                } finally {
                    deliveries.settle(delivery, "failed", "it did not go through: " + why.get());
                    why.remove();
                }
            } finally {
                Room.SENDING.give(room);
            }
        } catch (IOException e) { // it stays in the outbox, and is looked at again
            LOG.error("The file {} waits: {}", file, e.toString());
            pause();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    /** A disk that takes nothing is not asked every second for each file. */
    private void pause() {
        try {
            for (int i = 0; i < 10 && !isStopping(); i++) {
                Thread.sleep(1000);
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}

// SPDX-License-Identifier: GPL-3.0-or-later
package org.libredi.as2gateway;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import org.openas2.OpenAS2Exception;
import org.openas2.Session;
import org.openas2.WrappedException;
import org.openas2.message.AS2MessageMDN;
import org.openas2.message.Message;
import org.openas2.message.MessageMDN;
import org.openas2.processor.BaseActiveModule;
import org.openas2.processor.msgtracking.TrackingModule;
import org.openas2.processor.resender.ResenderModule;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/** Tells the connectors what became of each delivery, from the steps OpenAS2 tracks: see {@link Deliveries}. */
public class OutcomeModule extends BaseActiveModule implements TrackingModule {
    private static final Logger LOG = LoggerFactory.getLogger(OutcomeModule.class);
    private Path folder;
    private Deliveries deliveries;
    private ScheduledExecutorService sweeper;

    @Override
    public void init(Session session, Map<String, String> parameters) throws OpenAS2Exception {
        super.init(session, parameters);
        folder = Path.of(getParameter("folder", true));
        try {
            Files.createDirectories(folder);
            if ("true".equals(getParameter("sends", true))) { // before the folders are polled
                deliveries = new Deliveries(folder.resolve("outcomes"), folder.resolve("outbox"),
                        Path.of(getParameter("state", true)),
                        Duration.ofSeconds(getParameterInt("receipt_wait_seconds", true) + 900L));
            }
        } catch (IOException e) {
            throw new WrappedException(e);
        }
    }

    @Override
    public String getModuleAction() {
        return DO_TRACK_MSG;
    }

    @Override
    public boolean canHandle(String action, Message msg, Map<String, Object> options) {
        return DO_TRACK_MSG.equals(action);
    }

    @Override
    public void handle(String action, Message msg, Map<String, Object> options) {
        String delivery = msg.getAttribute("delivery");
        if (delivery == null || deliveries == null) {
            return; // a received message: its file in the inbox says what there is to say
        }
        Map<String, Object> said = new LinkedHashMap<>();
        said.put("messageId", msg.getMessageID());
        Object retries = msg.getOption(ResenderModule.OPTION_RETRIES);
        said.put("attempts", retries == null ? 1 : Integer.parseInt(retries.toString()) + 1);
        MessageMDN mdn = msg.getMDN();
        if (mdn != null) {
            said.put("disposition", shorten(mdn.getAttribute(AS2MessageMDN.MDNA_DISPOSITION)));
            said.put("mic", shorten(mdn.getAttribute(AS2MessageMDN.MDNA_MIC)));
            said.put("receiptProblem", msg.getAttribute("receipt_problem"));
        }
        said.put("detail", shorten(msg.getLogMsg()));
        deliveries.step(delivery, String.valueOf(options.get("STATE")), said);
    }

    private static String shorten(String text) {
        return text == null || text.length() <= 500 ? text : text.substring(0, 500);
    }

    @Override
    public void doStart() {
        if (deliveries == null) {
            return;
        }
        sweeper = Executors.newSingleThreadScheduledExecutor(task -> {
            Thread thread = new Thread(task, "deliveries");
            thread.setDaemon(true);
            return thread;
        });
        sweeper.scheduleWithFixedDelay(() -> {
            try {
                deliveries.sweep();
            } catch (RuntimeException e) { // or it would be the last time
                LOG.error("The deliveries could not be looked at, tried again: {}", e.toString(), e);
            }
        }, 10, 10, TimeUnit.SECONDS);
    }

    @Override
    public void doStop() {
        if (sweeper != null) {
            sweeper.shutdown();
        }
    }

    @Override
    public boolean healthcheck(List<String> failures) {
        String problem = deliveries == null ? null : deliveries.problem();
        try {
            long free = Files.getFileStore(folder).getUsableSpace();
            if (free < 4 * Long.getLong("as2.max_bytes")) {
                problem = "only " + (free >> 20) + " MiB are free in " + folder;
            } else if (!Files.isWritable(folder)) {
                problem = folder + " cannot be written";
            }
        } catch (IOException e) {
            problem = folder + " cannot be read: " + e.getMessage();
        }
        if (problem != null) {
            LOG.error("The gateway cannot do its work: {}", problem);
            failures.add(problem);
        }
        return problem == null;
    }
}

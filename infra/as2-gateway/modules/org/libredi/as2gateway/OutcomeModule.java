// SPDX-License-Identifier: GPL-3.0-or-later
package org.libredi.as2gateway;

import java.io.IOException;
import java.io.ObjectInputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;
import org.openas2.OpenAS2Exception;
import org.openas2.Session;
import org.openas2.WrappedException;
import org.openas2.message.AS2MessageMDN;
import org.openas2.message.Message;
import org.openas2.message.MessageMDN;
import org.openas2.processor.BaseActiveModule;
import org.openas2.processor.msgtracking.TrackingModule;
import org.openas2.processor.resender.ResenderModule;
import org.openas2.processor.sender.SenderModule;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Tells the connectors what became of each delivery: {@code outcomes/<delivery>.json}, written again at
 * each step OpenAS2 tracks. {@code outcome} is {@code delivered} or {@code failed} once it is over, and
 * does not change after: the connectors remove the file before they hand the same delivery over again.
 *
 * <p>At start nothing is being sent, so a delivery that is not over was cut off, unless it waits for its
 * asynchronous receipt. OpenAS2 would leave it for an hour; this module says {@code interrupted} at once,
 * and clears what OpenAS2 kept of it. The partner may have it: it is sent again under the same
 * Message-ID, by which the partner knows it.
 */
public class OutcomeModule extends BaseActiveModule implements TrackingModule {
    private static final Logger LOG = LoggerFactory.getLogger(OutcomeModule.class);
    /** A file being sent, as as2_message_id_format names it. */
    private static final Pattern PENDING = Pattern.compile("([0-9a-f]{32})@.*");
    /** The steps after which OpenAS2 does nothing more for the message. */
    private static final Map<String, String> OVER = Map.of(
            Message.MSG_STATE_MSG_SENT_MDN_RECEIVED_OK, "delivered",
            Message.MSG_STATE_SEND_FAIL, "failed",
            Message.MSG_STATE_MDN_ASYNC_RECEIVE_FAIL, "failed",
            Message.MSG_STATE_MSG_SENT_MDN_PROCESSING_ERROR, "failed");
    private Path folder;
    private Path state;
    private boolean sends;

    @Override
    public void init(Session session, Map<String, String> parameters) throws OpenAS2Exception {
        super.init(session, parameters);
        folder = Path.of(getParameter("folder", true));
        state = Path.of(getParameter("state", true));
        sends = !"false".equals(getParameter("sends", "true"));
        try {
            Files.createDirectories(folder);
            if (sends) { // before the folders are polled, which starts after the modules are made
                sayInterrupted();
            }
        } catch (IOException e) {
            throw new WrappedException(e);
        }
    }

    private void sayInterrupted() throws IOException {
        Set<String> cutOff = new TreeSet<>();
        for (Path file : list(state.resolve("pending"))) {
            Matcher name = PENDING.matcher(file.getFileName().toString());
            if (name.matches()) {
                cutOff.add(name.group(1));
            }
        }
        for (Path file : list(state.resolve("resend"))) {
            if (holdsASend(file)) { // its pending file is in the list above; an MDN to send again stays
                Files.delete(file);
            }
        }
        for (String delivery : cutOff) {
            Path file = folder.resolve(delivery + ".json");
            Map<String, Object> fields = Exchange.readJson(file);
            if (fields != null && fields.get("outcome") == null
                    && Message.MSG_STATE_MSG_SENT_AWAIT_ASYNC_MDN_RESPONSE.equals(fields.get("step"))) {
                continue;
            }
            if (fields == null) { // stopped between the outbox and the first step
                fields = new LinkedHashMap<>();
            }
            if (fields.get("outcome") == null) {
                fields.put("outcome", "interrupted");
                fields.put("at", Instant.now().toString());
                Exchange.writeJson(file, fields);
                LOG.warn("The gateway was stopped while it sent delivery {}: the connectors send it again", delivery);
            }
            for (String kept : List.of("pending", "pending-info")) {
                for (Path left : list(state.resolve(kept))) {
                    if (left.getFileName().toString().startsWith(delivery + "@")) {
                        Files.delete(left);
                    }
                }
            }
        }
    }

    private static List<Path> list(Path folder) throws IOException {
        if (!Files.isDirectory(folder)) {
            return List.of();
        }
        try (Stream<Path> files = Files.list(folder)) {
            return files.toList();
        }
    }

    /** What the resender queued starts with the name of its action. */
    private static boolean holdsASend(Path file) {
        try (ObjectInputStream in = new ObjectInputStream(Files.newInputStream(file))) {
            return SenderModule.DO_SEND.equals(in.readObject());
        } catch (IOException | ClassNotFoundException e) {
            LOG.warn("A file of the resend queue cannot be read: {}", file.getFileName());
            return false;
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
    public synchronized void handle(String action, Message msg, Map<String, Object> options) throws OpenAS2Exception {
        String delivery = msg.getAttribute("delivery");
        if (delivery == null || !delivery.matches("[0-9a-f]{32}")) {
            return; // a received message: its file in the inbox says what there is to say
        }
        Path file = folder.resolve(delivery + ".json");
        String step = String.valueOf(options.get("STATE"));
        try {
            Map<String, Object> fields = Exchange.readJson(file);
            if (fields == null) {
                fields = new LinkedHashMap<>();
            }
            fields.put("step", step);
            fields.put("at", Instant.now().toString());
            fields.put("messageId", msg.getMessageID());
            Object retries = msg.getOption(ResenderModule.OPTION_RETRIES);
            fields.put("attempts", retries == null ? 1 : Integer.parseInt(retries.toString()) + 1);
            MessageMDN mdn = msg.getMDN();
            if (mdn != null) {
                fields.put("disposition", shorten(mdn.getAttribute(AS2MessageMDN.MDNA_DISPOSITION)));
                fields.put("mic", shorten(mdn.getAttribute(AS2MessageMDN.MDNA_MIC)));
                fields.put("receiptProblem", msg.getAttribute("receipt_problem"));
            }
            fields.put("detail", shorten(msg.getLogMsg()));
            fields.putIfAbsent("outcome", null);
            if (fields.get("outcome") == null) {
                fields.put("outcome", OVER.get(step));
            }
            Exchange.writeJson(file, fields);
        } catch (IOException e) {
            throw new WrappedException(e);
        }
    }

    private static String shorten(String text) {
        return text == null || text.length() <= 500 ? text : text.substring(0, 500);
    }

    @Override
    public void doStart() {
        // Nothing runs between two messages.
    }

    @Override
    public void doStop() {
        // Nothing to stop.
    }

    @Override
    public boolean healthcheck(List<String> failures) {
        if (Files.isWritable(folder)) {
            return true;
        }
        failures.add("the folder of the outcomes cannot be written: " + folder);
        return false;
    }
}

// SPDX-License-Identifier: GPL-3.0-or-later
package org.libredi.as2gateway;

import com.fasterxml.jackson.core.JacksonException;
import java.io.IOException;
import java.io.InputStream;
import java.io.ObjectInputStream;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.FileTime;
import java.time.Duration;
import java.time.Instant;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;
import org.openas2.message.Message;
import org.openas2.processor.sender.SenderModule;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The deliveries the gateway has not finished, and the file that says what became of each,
 * {@code outcomes/<delivery>.json}. <b>Each one ends with an outcome</b>: {@code delivered}, {@code failed},
 * or {@code interrupted} when nobody can say, and the connectors send it again under the same Message-ID,
 * by which the partner knows it. OpenAS2 says nothing of some of its failures, and its words are lost when
 * the disk is full: what is open and held by nothing is ended here.
 */
final class Deliveries {
    private static final Logger LOG = LoggerFactory.getLogger(Deliveries.class);
    static final String NAME = "[0-9a-f]{32}";
    /** A file being sent, as as2_message_id_format names it. */
    private static final Pattern PENDING = Pattern.compile("(" + NAME + ")@.*");
    private static final Pattern HANDED_OVER = Pattern.compile("(" + NAME + ")\\|.+");
    /** The steps after which OpenAS2 does nothing more for the message. */
    private static final Map<String, String> OVER = Map.of(
            Message.MSG_STATE_MSG_SENT_MDN_RECEIVED_OK, "delivered",
            Message.MSG_STATE_SEND_FAIL, "failed",
            Message.MSG_STATE_MDN_ASYNC_RECEIVE_FAIL, "failed",
            Message.MSG_STATE_MSG_SENT_MDN_PROCESSING_ERROR, "failed");
    private static final Duration QUIET = Duration.ofMinutes(1);
    /** Longer than OpenAS2 takes to stop its pollers and start them again with a new configuration. */
    private static final Duration RELOAD = Duration.ofMinutes(2);

    /** The ones of this process; null on a replica that only receives. */
    private static volatile Deliveries current;

    private final Path outcomes;
    private final Path outbox;
    private final Path state;
    private final Duration longest;
    private final Map<String, Open> open = new ConcurrentHashMap<>();
    /** Outcomes the disk refused. */
    private final Map<String, Map<String, Object>> unsaved = new ConcurrentHashMap<>();
    /** The folders of the outbox that are polled, and since when the others are not any more. */
    private final Set<Path> polled = ConcurrentHashMap.newKeySet();
    private final Map<Path, Instant> left = new ConcurrentHashMap<>();
    private final Instant began = Instant.now();

    private record Open(Map<String, Object> fields, Instant touched) {
    }

    Deliveries(Path outcomes, Path outbox, Path state, Duration longest) throws IOException {
        this.outcomes = outcomes;
        this.outbox = outbox;
        this.state = state;
        this.longest = longest;
        Files.createDirectories(outcomes);
        recover();
        current = this;
    }

    static Deliveries current() {
        return current;
    }

    /**
     * At start nothing is being sent: what is not over was cut off, unless it waits for its asynchronous
     * receipt. What OpenAS2 kept of it goes, or it would send it on its own later.
     */
    private void recover() throws IOException {
        Set<String> pending = pending();
        Set<String> cutOff = new HashSet<>(pending);
        Set<String> waiting = new HashSet<>(); // what was not taken yet is sent as if nothing had happened
        for (Path folder : list(outbox)) {
            for (Path file : list(folder)) {
                Matcher name = HANDED_OVER.matcher(file.getFileName().toString());
                if (name.matches()) {
                    waiting.add(name.group(1));
                }
            }
        }
        cutOff.removeAll(waiting);
        for (Path file : list(outcomes)) {
            String name = file.getFileName().toString();
            if (!name.matches(NAME + "\\.json")) {
                continue;
            }
            String delivery = name.substring(0, 32);
            Map<String, Object> fields = read(file);
            if (fields.get("outcome") != null || waiting.contains(delivery)) {
                continue;
            }
            if (pending.contains(delivery)
                    && Message.MSG_STATE_MSG_SENT_AWAIT_ASYNC_MDN_RESPONSE.equals(fields.get("step"))) {
                open.put(delivery, new Open(fields, Instant.now()));
                cutOff.remove(delivery);
            } else {
                cutOff.add(delivery);
            }
        }
        for (Path file : list(state.resolve("resend"))) {
            if (file.getFileName().toString().startsWith(".") || holdsASend(file)) { // a receipt to send stays
                Files.delete(file);
            }
        }
        for (Path file : list(outcomes)) { // half written when it was killed
            if (file.getFileName().toString().startsWith(".")) {
                Files.delete(file);
            }
        }
        for (String delivery : cutOff) {
            Path file = outcomes.resolve(delivery + ".json");
            Map<String, Object> fields = Files.exists(file) ? read(file) : new LinkedHashMap<>();
            if (fields.get("outcome") == null) {
                end(delivery, fields, "interrupted", "the gateway was stopped while it sent it");
            }
            forget(delivery);
        }
    }

    /**
     * A delivery is about to be sent: the ones before it under this name are over. It is on the disk before
     * OpenAS2 has it, so that it is known at the next start, whatever happens; an error leaves it unsent.
     */
    void open(String delivery, String endpoint) throws IOException {
        Map<String, Object> fields = new LinkedHashMap<>();
        fields.put("outcome", null);
        fields.put("endpoint", endpoint);
        Exchange.writeJson(outcomes.resolve(delivery + ".json"), fields, true);
        unsaved.remove(delivery);
        open.put(delivery, new Open(fields, Instant.now()));
    }

    /** The endpoint an open delivery was handed over for, or null. */
    String endpoint(String delivery) {
        Open one = delivery == null ? null : open.get(delivery);
        return one == null ? null : String.valueOf(one.fields.get("endpoint"));
    }

    /** Takes a step OpenAS2 tracks; one that comes after the outcome changes nothing. */
    void step(String delivery, String step, Map<String, Object> said) {
        open.computeIfPresent(delivery, (id, one) -> {
            one.fields.putAll(said);
            one.fields.put("step", step);
            if (OVER.containsKey(step)) {
                return end(id, one.fields, OVER.get(step), null);
            }
            one.fields.put("at", Instant.now().toString());
            try { // where it stands, for who looks: the outcome is the one that must be on the disk
                Exchange.writeJson(outcomes.resolve(id + ".json"), one.fields, false);
            } catch (IOException e) {
                LOG.warn("The step {} of delivery {} cannot be written: {}", step, id, e.toString());
            }
            return new Open(one.fields, Instant.now());
        });
    }

    /** Ends a delivery OpenAS2 holds nothing of any more, when it did not say how it ended. */
    void settle(String delivery, String outcome, String why) {
        open.computeIfPresent(delivery, (id, one) ->
                Files.exists(state.resolve("pending").resolve(id + "@libredi")) ? one : end(id, one.fields, outcome, why));
    }

    /** Ends a delivery the resender is done with, when it neither queued it again nor said how it ended. */
    void settleResent(String delivery) throws IOException {
        Open one = open.get(delivery);
        if (one == null || Message.MSG_STATE_MSG_SENT_AWAIT_ASYNC_MDN_RESPONSE.equals(one.fields.get("step"))) {
            return;
        }
        for (Path file : list(state.resolve("resend"))) {
            if (file.getFileName().toString().contains("." + delivery + ".")) {
                return;
            }
        }
        forget(delivery);
        settle(delivery, "failed", "it could not be sent again: see the log of the gateway");
    }

    /** Writes the outcome, or keeps it until the disk takes it. Returns null: the delivery is over. */
    private Open end(String delivery, Map<String, Object> fields, String outcome, String why) {
        fields.put("outcome", outcome);
        fields.put("at", Instant.now().toString());
        if (why != null) { // on one line, as some of OpenAS2's are not
            fields.putIfAbsent("detail", why.replaceAll("\\bnull\\s+|\\s+", " ").trim());
        }
        LOG.info("Delivery {} {}{}", delivery, outcome, why == null ? "" : ": " + why);
        try {
            Exchange.writeJson(outcomes.resolve(delivery + ".json"), fields, true);
        } catch (IOException e) {
            LOG.error("The outcome of delivery {} cannot be written, tried again until it is: {}", delivery, e.toString());
            unsaved.put(delivery, fields);
        }
        return null;
    }

    void polls(Path folder, boolean polls) {
        Path name = folder.toAbsolutePath().normalize();
        if (polls) {
            polled.add(name);
            left.remove(name);
        } else {
            left.put(name, Instant.now());
            polled.remove(name);
        }
    }

    /** Every few seconds: what is left over, what could not be written, what nothing holds any more. */
    void sweep() {
        Instant now = Instant.now();
        try { // first, as it gives the disk room
            for (String folder : List.of("failed", "resend-failed")) { // the connectors have the file they gave
                for (Path file : list(state.resolve(folder))) {
                    if (olderThan(file, now.minus(QUIET))) {
                        Files.deleteIfExists(file);
                    }
                }
            }
        } catch (IOException e) {
            LOG.error("What is left of the failed deliveries cannot be removed: {}", e.toString());
        }
        unsaved.forEach((delivery, fields) -> {
            try {
                Exchange.writeJson(outcomes.resolve(delivery + ".json"), fields, true);
                unsaved.remove(delivery, fields);
            } catch (IOException e) {
                LOG.error("The outcome of delivery {} still cannot be written: {}", delivery, e.toString());
            }
        });
        open.forEach((delivery, one) -> {
            if (one.touched.isBefore(now.minus(longest))) {
                LOG.error("Delivery {} waited longer than it may: nothing more is expected of it", delivery);
                try {
                    forget(delivery);
                } catch (IOException e) {
                    LOG.error("What is left of delivery {} cannot be removed: {}", delivery, e.toString());
                }
            }
            if (one.touched.isBefore(now.minus(QUIET))) {
                settle(delivery, "interrupted", "nothing holds it any more and it did not say how it ended");
            }
        });
        try {
            refuseStrays(now);
        } catch (IOException e) {
            LOG.error("The outbox cannot be read: {}", e.toString());
        }
    }

    /** A file nobody will send: its folder belongs to no partner of the configuration, or its name is not ours. */
    private void refuseStrays(Instant now) throws IOException {
        for (Path folder : list(outbox)) {
            Path name = folder.toAbsolutePath().normalize();
            if (!Files.isDirectory(folder) || polled.contains(name)
                    || left.getOrDefault(name, began).isAfter(now.minus(RELOAD))) {
                continue;
            }
            for (Path file : list(folder)) {
                if (!file.getFileName().toString().startsWith(".") && olderThan(file, now.minus(QUIET))) {
                    try {
                        refuse(file, "no partner of the configuration is sent the files of endpoint " + folder.getFileName());
                    } catch (IOException e) { // the others do not wait for it
                        LOG.error("The file {} cannot be put aside either: {}", file, e.toString());
                    }
                }
            }
        }
    }

    void refuse(Path file, String why) throws IOException {
        LOG.error("The file {} is not sent: {}", file, why);
        Path failed = state.resolve("failed");
        Files.createDirectories(failed);
        Matcher name = HANDED_OVER.matcher(file.getFileName().toString());
        if (name.matches()) { // said first: a file that is gone without a word is a lost delivery
            Map<String, Object> fields = new LinkedHashMap<>();
            fields.put("outcome", "failed");
            fields.put("endpoint", file.getParent().getFileName().toString());
            fields.put("detail", why);
            fields.put("at", Instant.now().toString());
            Exchange.writeJson(outcomes.resolve(name.group(1) + ".json"), fields, true);
        }
        Files.move(file, failed.resolve(name.matches() ? name.group(1) : UUID.randomUUID().toString()),
                StandardCopyOption.REPLACE_EXISTING);
    }

    /** What keeps the gateway from doing its work, or null. */
    String problem() {
        return unsaved.isEmpty() ? null : unsaved.size() + " outcomes cannot be written";
    }

    private Set<String> pending() throws IOException {
        Set<String> names = new HashSet<>();
        for (Path file : list(state.resolve("pending"))) {
            Matcher name = PENDING.matcher(file.getFileName().toString());
            if (name.matches()) {
                names.add(name.group(1));
            }
        }
        return names;
    }

    private void forget(String delivery) throws IOException {
        for (String kept : List.of("pending/" + delivery + "@libredi", "pending/" + delivery + "@libredi.object",
                "pending-info/" + delivery + "@libredi")) {
            Files.deleteIfExists(state.resolve(kept));
        }
    }

    /** One broken file must not keep the gateway from starting: it says nothing, as if the delivery had just begun. */
    private static Map<String, Object> read(Path file) throws IOException {
        try {
            Map<String, Object> fields = Exchange.readJson(file);
            if (fields != null) {
                return fields;
            }
        } catch (JacksonException e) {
            LOG.error("The file {} cannot be read: {}", file, e.getMessage());
        }
        return new LinkedHashMap<>();
    }

    private static boolean olderThan(Path file, Instant when) throws IOException {
        try {
            // When it took its name here, however old its content is.
            return ((FileTime) Files.getAttribute(file, "unix:ctime")).compareTo(FileTime.from(when)) < 0;
        } catch (NoSuchFileException e) {
            return false; // handed on meanwhile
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
        try (InputStream bytes = Files.newInputStream(file); ObjectInputStream in = new ObjectInputStream(bytes)) {
            return SenderModule.DO_SEND.equals(in.readObject());
        } catch (IOException | ClassNotFoundException e) {
            LOG.warn("A file of the resend queue cannot be read: {}", file.getFileName());
            return false;
        }
    }
}

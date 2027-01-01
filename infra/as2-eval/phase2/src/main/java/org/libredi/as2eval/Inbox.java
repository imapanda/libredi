package org.libredi.as2eval;

import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.DigestInputStream;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.Map;
import java.util.Objects;
import java.util.Objects;

import org.jspecify.annotations.NonNull;
import org.jspecify.annotations.Nullable;

import com.helger.base.state.ETriState;
import com.helger.phase2.cert.AbstractCertificateFactory;
import com.helger.phase2.cert.CertificateFactory;
import com.helger.phase2.crypto.ECryptoAlgorithmSign;
import com.helger.phase2.disposition.AS2DispositionException;
import com.helger.phase2.disposition.DispositionType;
import com.helger.phase2.exception.AS2Exception;
import com.helger.phase2.message.IMessage;
import com.helger.phase2.partner.AbstractPartnershipFactory;
import com.helger.phase2.partner.Partnership;
import com.helger.phase2.processor.DefaultMessageProcessor;
import com.helger.phase2.processor.module.AbstractProcessorModule;
import com.helger.phase2.processor.receiver.AS2MDNReceiverModule;
import com.helger.phase2.processor.receiver.AS2ReceiverModule;
import com.helger.phase2.processor.receiver.net.AS2MDNReceiverHandler;
import com.helger.phase2.processor.sender.AsynchMDNSenderModule;
import com.helger.phase2.processor.storage.IProcessorStorageModule;
import com.helger.phase2.session.AS2Session;
import com.helger.security.keystore.EKeyStoreType;
import com.helger.typeconvert.collection.StringMap;

import jakarta.mail.internet.MimeBodyPart;

// The receiving side: phase2's AS2 receiver (port 8080) and asynchronous MDN receiver (port 8081),
// a storage module that writes each delivered file, and the JSON events.
final class Inbox {
    private Inbox() {}

    // The partnerships are added by hand. They are found by AS2 ids alone: for an asynchronous MDN phase2
    // searches with a key alias that is still null, which the default lookup would not match.
    private static final class Partnerships extends AbstractPartnershipFactory {
        @Override
        @NonNull
        public Partnership getPartnership(@NonNull Partnership wanted) throws AS2Exception {
            for (Partnership p : getAllPartnerships()) {
                if (Objects.equals(p.getSenderAS2ID(), wanted.getSenderAS2ID())
                        && Objects.equals(p.getReceiverAS2ID(), wanted.getReceiverAS2ID())) {
                    return p;
                }
            }
            return super.getPartnership(wanted);
        }
    }

    static AS2Session start(Station.Config c, Path keystore, Path work, Outbox outbox) throws Exception {
        AS2Session session = new AS2Session();
        // Only the pinned certificate of the partner is trusted, never the one sent in the message.
        session.setCryptoVerifyUseCertificateInBodyPart(false);

        CertificateFactory certs = new CertificateFactory();
        StringMap type = new StringMap();
        type.putIn(AbstractCertificateFactory.ATTR_TYPE, EKeyStoreType.PKCS12.getID());
        certs.initDynamicComponent(session, type);
        certs.setFilename(keystore.toString());
        certs.setPassword(Keys.PASSWORD);
        certs.setSaveChangesToFile(false);
        certs.load();
        session.setCertificateFactory(certs);

        // PARTNER -> SELF: signed and encrypted messages only, whatever the message claims.
        Partnership in = new Partnership("in");
        in.setSenderAS2ID(c.partner());
        in.setSenderX509Alias(Keys.PARTNER);
        in.setReceiverAS2ID(c.self());
        in.setReceiverX509Alias(Keys.SELF);
        in.setSigningAlgorithm(ECryptoAlgorithmSign.DIGEST_SHA_256);
        in.setForceDecrypt(true);
        in.setForceVerify(true);
        in.setVerifyUseCertificateInBodyPart(ETriState.FALSE);
        Partnerships partnerships = new Partnerships();
        partnerships.initDynamicComponent(session, null);
        partnerships.addPartnership(in);
        // SELF -> PARTNER: phase2 looks it up again when an asynchronous MDN answers one of our messages.
        Partnership out = new Partnership("out");
        out.setSenderAS2ID(c.self());
        out.setSenderX509Alias(Keys.SELF);
        out.setReceiverAS2ID(c.partner());
        out.setReceiverX509Alias(Keys.PARTNER);
        partnerships.addPartnership(out);
        session.setPartnershipFactory(partnerships);

        DefaultMessageProcessor processor = new DefaultMessageProcessor();
        processor.initDynamicComponent(session, null);
        session.setMessageProcessor(processor);
        // Where the sender keeps the MIC of a message while it waits for its asynchronous MDN.
        processor.setPendingMDNFolder(Files.createDirectories(work.resolve("pending")).toString());
        processor.setPendingMDNInfoFolder(Files.createDirectories(work.resolve("pending-info")).toString());

        Store store = new Store(c.out());
        store.initDynamicComponent(session, null);
        processor.addModule(store);

        processor.addModule(net(new Receiver(), session, c.as2Port(), work));
        processor.addModule(net(new MdnReceiver(outbox), session, c.mdnPort(), work));
        AsynchMDNSenderModule mdnSender = new AsynchMDNSenderModule();
        mdnSender.initDynamicComponent(session, null);
        processor.addModule(mdnSender);

        processor.startActiveModules();
        return session;
    }

    private static <T extends com.helger.phase2.processor.receiver.AbstractActiveNetModule> T net(
            T module, AS2Session session, int port, Path work) throws Exception {
        module.initDynamicComponent(session, null);
        module.setPort(port);
        module.setErrorDirectory(Files.createDirectories(work.resolve("errors")).toString());
        return module;
    }

    static String id(IMessage msg) {
        String id = msg.getMessageID();
        if (id == null) {
            id = msg.getHeader("Message-ID");
        }
        return id == null ? null : id.replaceAll("^<|>$", "");
    }

    /** Short reason for an event: the disposition, then the innermost cause. */
    static String reason(AS2Exception ex) {
        String reason = ex instanceof AS2DispositionException d
                ? d.getDisposition().getAsString() : ex.getClass().getSimpleName();
        Throwable root = ex;
        while (root.getCause() != null) {
            root = root.getCause();
        }
        return root != ex && root.getMessage() != null ? reason + ": " + root.getMessage() : reason;
    }

    /** Logs each refused message as an event, then lets phase2 handle the error as usual. */
    private static final class Receiver extends AS2ReceiverModule {
        @Override
        public void handleError(@NonNull IMessage msg, @NonNull AS2Exception ex) {
            Json.event("event", "refused", "messageId", id(msg), "reason", reason(ex));
            super.handleError(msg, ex);
        }
    }

    /** Hands every asynchronous MDN to the outbox; a rejected one fails the sends that wait. */
    private static final class MdnReceiver extends AS2MDNReceiverModule {
        private final Outbox outbox;

        MdnReceiver(Outbox outbox) {
            this.outbox = outbox;
        }

        @Override
        @NonNull
        public AS2MDNReceiverHandler createHandler() {
            AS2MDNReceiverHandler handler = super.createHandler();
            handler.setIncomingMDNCallback(outbox);
            return handler;
        }

        @Override
        public void handleError(@NonNull IMessage msg, @NonNull AS2Exception ex) {
            outbox.failWaiting("asynchronous MDN rejected: " + reason(ex));
            super.handleError(msg, ex);
        }
    }

    /** Writes the received file to OUT and logs it, with the SHA-256 of what was written. */
    private static final class Store extends AbstractProcessorModule implements IProcessorStorageModule {
        private final Path out;

        Store(Path out) {
            this.out = out;
        }

        @Override
        public boolean canHandle(@NonNull String action, @NonNull IMessage msg, @Nullable Map<String, Object> options) {
            return DO_STORE.equals(action);
        }

        @Override
        public void handle(@NonNull String action, @NonNull IMessage msg, @Nullable Map<String, Object> options)
                throws AS2Exception {
            try {
                MimeBodyPart part = msg.getData();
                String name = part.getFileName() == null ? null : Path.of(part.getFileName()).getFileName().toString();
                if (name == null || name.isBlank()) {
                    name = "message-" + System.nanoTime();
                }
                Path target = Files.createDirectories(out).resolve(name);
                if (Files.exists(target)) {
                    target = out.resolve(System.currentTimeMillis() + "-" + name);
                }
                MessageDigest sha = MessageDigest.getInstance("SHA-256");
                long size;
                try (InputStream in = new DigestInputStream(part.getInputStream(), sha)) {
                    size = Files.copy(in, target);
                }
                Json.event("event", "delivered", "messageId", id(msg), "filename", name,
                        "sha256", HexFormat.of().formatHex(sha.digest()), "size", size);
            } catch (Exception ex) {
                throw new AS2DispositionException(DispositionType.createError("unexpected-processing-error"),
                        "An error occurred while storing the data to the file system.", ex);
            }
        }
    }
}

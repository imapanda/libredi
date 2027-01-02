package org.libredi.as2eval;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;

import org.jspecify.annotations.NonNull;
import org.jspecify.annotations.Nullable;

import com.helger.mail.cte.EContentTransferEncoding;
import com.helger.base.state.ETriState;
import com.helger.phase2.client.AS2Client;
import com.helger.phase2.client.AS2ClientRequest;
import com.helger.phase2.client.AS2ClientResponse;
import com.helger.phase2.client.AS2ClientSettings;
import com.helger.phase2.crypto.ECompressionType;
import com.helger.phase2.crypto.ECryptoAlgorithmCrypt;
import com.helger.phase2.crypto.ECryptoAlgorithmSign;
import com.helger.phase2.disposition.DispositionOptions;
import com.helger.phase2.disposition.DispositionType;
import com.helger.phase2.message.AS2Message;
import com.helger.phase2.message.IMessageMDN;
import com.helger.phase2.partner.Partnership;
import com.helger.phase2.processor.sender.AS2SenderModule;
import com.helger.phase2.util.http.IAS2IncomingMDNCallback;
import com.helger.security.keystore.EKeyStoreType;

import jakarta.mail.MessagingException;

// The sending side: phase2's own AS2 client, and the MDN results that phase2 reports through its
// callback (it reports both synchronous and asynchronous MDNs there: signature checked, MIC compared).
final class Outbox extends AS2Client implements IAS2IncomingMDNCallback {
    /** What phase2 found in an MDN. */
    private record Mdn(String disposition, boolean signed, String mic) {}

    private static final long ASYNC_WAIT_SECONDS = 60;

    private final Station.Config config;
    private final Path keystore;
    private final Path work;
    private final Map<String, CompletableFuture<Mdn>> waiting = new ConcurrentHashMap<>();

    Outbox(Station.Config config, Path keystore, Path work) {
        this.config = config;
        this.keystore = keystore;
        this.work = work;
        setAS2SenderModuleFactory(() -> {
            AS2SenderModule sender = new AS2SenderModule();
            sender.setIncomingMDNCallback(this);
            return sender;
        });
    }

    /** The partner's certificate is pinned, and an MDN that is not signed is an error. */
    @Override
    @NonNull
    protected Partnership buildPartnership(@NonNull AS2ClientSettings settings) {
        Partnership partnership = super.buildPartnership(settings);
        partnership.setForceVerify(true);
        partnership.setVerifyUseCertificateInBodyPart(ETriState.FALSE);
        return partnership;
    }

    /** The answer is registered before the message leaves: an MDN may come back at once. */
    @Override
    @NonNull
    protected AS2Message createMessage(@NonNull Partnership partnership, @NonNull AS2ClientRequest request)
            throws MessagingException {
        AS2Message msg = super.createMessage(partnership, request);
        waiting.put(Inbox.id(msg), new CompletableFuture<>());
        return msg;
    }

    @Override
    public void onIncomingMDN(boolean synchronous, @NonNull IMessageMDN mdn, @Nullable String from,
            @Nullable String to, @Nullable String disposition, @Nullable String returnedMic,
            @Nullable String originalMessageId, boolean signed, boolean micMatched) {
        String mic = returnedMic == null || returnedMic.isBlank() ? "none" : micMatched ? "match" : "mismatch";
        String id = originalMessageId == null ? null : originalMessageId.replaceAll("^<|>$", "");
        CompletableFuture<Mdn> answer = id == null ? null : waiting.get(id);
        if (answer != null) {
            answer.complete(new Mdn(disposition, signed, mic));
        }
    }

    void failWaiting(String error) {
        waiting.values().forEach(f -> f.completeExceptionally(new IllegalStateException(error)));
    }

    /** Sends one file and returns the JSON line the control endpoint answers. */
    String send(Path file, boolean async, boolean compress) {
        long start = System.nanoTime();
        String id = null;
        Mdn mdn = null;
        String error = null;
        try {
            AS2ClientSettings settings = new AS2ClientSettings()
                    .setKeyStore(EKeyStoreType.PKCS12, keystore.toFile(), Keys.PASSWORD)
                    .setSaveKeyStoreChangesToFile(false)
                    .setPartnershipName(config.self() + "-" + config.partner())
                    .setSenderData(config.self(), config.self().toLowerCase() + "@example.test", Keys.SELF)
                    .setReceiverData(config.partner(), Keys.PARTNER, config.partnerUrl())
                    .setEncryptAndSign(ECryptoAlgorithmCrypt.CRYPT_AES256_CBC, ECryptoAlgorithmSign.DIGEST_SHA_256)
                    .setMDNRequested(true)
                    .setMDNOptions(new DispositionOptions()
                            .setProtocolImportance(DispositionOptions.IMPORTANCE_REQUIRED)
                            .setProtocol(DispositionOptions.PROTOCOL_PKCS7_SIGNATURE)
                            .setMICAlgImportance(DispositionOptions.IMPORTANCE_REQUIRED)
                            .setMICAlg(ECryptoAlgorithmSign.DIGEST_SHA_256))
                    .setPendingMDNFolder(work.resolve("pending").toString())
                    .setPendingMDNInfoFolder(work.resolve("pending-info").toString())
                    .setRetryCount(0);
            if (async) {
                settings.setAsyncMDNUrl(config.asyncMdnUrl());
            }
            if (compress) {
                settings.setCompress(ECompressionType.ZLIB, true); // RFC 5402: before signing
            }
            AS2ClientRequest request = new AS2ClientRequest("File " + file.getFileName())
                    .setContentType("application/EDIFACT")
                    .setData(Files.readAllBytes(file))
                    .setFilename(file.getFileName().toString())
                    .setContentTransferEncoding(EContentTransferEncoding.BINARY);

            AS2ClientResponse response = sendSynchronous(settings, request);
            id = response.getOriginalMessageID() == null ? null : response.getOriginalMessageID().replaceAll("^<|>$", "");
            if (response.hasException()) {
                error = String.valueOf(response.getException().getMessage());
            }
            CompletableFuture<Mdn> answer = id == null ? null : waiting.get(id);
            if (answer != null) {
                // Synchronous: already there. Asynchronous: the receiver on port 8081 completes it.
                mdn = async && error == null ? answer.get(ASYNC_WAIT_SECONDS, TimeUnit.SECONDS) : answer.getNow(null);
            }
            if (mdn == null && error == null) {
                error = "no MDN received";
            }
        } catch (java.util.concurrent.TimeoutException e) {
            error = "no asynchronous MDN within " + ASYNC_WAIT_SECONDS + " s";
        } catch (Exception e) {
            Throwable cause = e instanceof java.util.concurrent.ExecutionException && e.getCause() != null ? e.getCause() : e;
            error = String.valueOf(cause.getMessage());
        } finally {
            if (id != null) {
                waiting.remove(id);
            }
        }
        boolean ok = error == null && mdn != null && mdn.signed() && "match".equals(mdn.mic())
                && success(mdn.disposition());
        if (mdn != null && error == null && !ok) {
            error = !mdn.signed() ? "MDN not signed" : !"match".equals(mdn.mic()) ? "MIC " + mdn.mic()
                    : "disposition is not a success";
        }
        return Json.obj("messageId", id, "ok", ok, "disposition", mdn == null ? null : mdn.disposition(),
                "mic", mdn == null ? "none" : mdn.mic(), "ms", (System.nanoTime() - start) / 1_000_000,
                "error", error);
    }

    private static boolean success(String disposition) {
        try {
            DispositionType d = DispositionType.createFromString(disposition);
            return DispositionType.STATUS_PROCESSED.equals(d.getStatus()) && !d.isError() && !d.isWarning();
        } catch (Exception e) {
            return false;
        }
    }
}

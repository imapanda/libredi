// SPDX-License-Identifier: GPL-3.0-or-later
package org.libredi.as2gateway;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.DigestOutputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import jakarta.mail.MessagingException;
import org.openas2.OpenAS2Exception;
import org.openas2.Session;
import org.openas2.WrappedException;
import org.openas2.message.AS2Message;
import org.openas2.message.Message;
import org.openas2.processor.BaseProcessorModule;
import org.openas2.processor.storage.StorageModule;

/**
 * Stores a received message for the connectors, before its MDN is sent: the content in
 * {@code inbox/<endpoint>/<random>.data}, then what the message said of it in {@code <random>.json},
 * which is what the connectors look for. No name of the folder comes from the message: the endpoint is
 * an attribute of our side of the partnership. An error here refuses the message: the partner gets a
 * negative MDN and sends again. So does a content that Libredi would not record, empty or over
 * {@code as2.max_file_bytes}: a receipt says that we have a file.
 */
public class InboxModule extends BaseProcessorModule implements StorageModule {
    private final long largest = Long.getLong("as2.max_file_bytes", 50L << 20);
    private Path folder;

    @Override
    public void init(Session session, Map<String, String> parameters) throws OpenAS2Exception {
        super.init(session, parameters);
        folder = Path.of(getParameter("folder", true));
    }

    @Override
    public String getModuleAction() {
        return DO_STORE;
    }

    @Override
    public void handle(String action, Message msg, Map<String, Object> options) throws OpenAS2Exception {
        AS2Message message = (AS2Message) msg;
        Object endpoint = msg.getPartnership().getReceiverID("endpoint");
        if (endpoint == null || !endpoint.toString().matches("[1-9][0-9]{0,18}")) {
            throw new OpenAS2Exception("The partnership " + msg.getPartnership().getName() + " names no endpoint");
        }
        if (!message.isRxdMsgWasSigned()) { // OpenAS2 refused it already: never stored whatever its settings
            throw new OpenAS2Exception("A message that is not signed is not stored" + msg.getLogMsgID());
        }
        if (!message.isRxdMsgWasEncrypted()
                && "true".equals(msg.getPartnership().getAttribute("require_encryption"))) {
            throw new OpenAS2Exception("The message is not encrypted, as the endpoint requires" + msg.getLogMsgID());
        }
        if (msg.isRequestingAsynchMDN() && msg.getPartnership().getAttribute("mdn_relay") == null) {
            throw new OpenAS2Exception("No asynchronous receipt for this partner" + msg.getLogMsgID());
        }
        Path inbox = folder.resolve(endpoint.toString());
        String name = UUID.randomUUID().toString();
        Path data = inbox.resolve(name + ".data");
        Path described = inbox.resolve(name + ".json");
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            Exchange.write(data, true, out -> {
                try (InputStream in = msg.getData().getInputStream()) {
                    in.transferTo(new DigestOutputStream(out, digest));
                } catch (MessagingException e) {
                    throw new IOException(e);
                }
            });
            long size = Files.size(data);
            if (size == 0 || size > largest) {
                throw new IOException("The content has " + size + " bytes: nothing between 1 and " + largest
                        + ", which Libredi records" + msg.getLogMsgID());
            }
            Map<String, Object> fields = new LinkedHashMap<>();
            fields.put("messageId", msg.getMessageID());
            fields.put("fileName", msg.getPayloadFilename());
            fields.put("contentType", msg.getContentType());
            fields.put("size", size);
            fields.put("sha256", HexFormat.of().formatHex(digest.digest()));
            fields.put("encrypted", message.isRxdMsgWasEncrypted());
            fields.put("signedWith", msg.getSenderX509Alias());
            fields.put("encryptedTo", msg.getReceiverX509Alias());
            fields.put("receivedAt", Instant.now().toString());
            Exchange.writeJson(described, fields, true);
        } catch (IOException | NoSuchAlgorithmException | RuntimeException e) {
            try { // the description first: the connectors never see one without its content
                Files.deleteIfExists(described);
                Files.deleteIfExists(data);
            } catch (IOException left) { // the connectors remove a content without its description after a while
                e.addSuppressed(left);
            }
            throw new WrappedException(e);
        }
    }
}

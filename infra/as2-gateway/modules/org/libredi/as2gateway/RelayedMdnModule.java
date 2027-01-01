// SPDX-License-Identifier: GPL-3.0-or-later
package org.libredi.as2gateway;

import jakarta.mail.MessagingException;
import jakarta.mail.internet.InternetHeaders;
import jakarta.mail.internet.MimeBodyPart;
import java.io.BufferedOutputStream;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import org.openas2.OpenAS2Exception;
import org.openas2.WrappedException;
import org.openas2.message.AS2Message;
import org.openas2.message.Message;
import org.openas2.processor.resender.ResenderModule;
import org.openas2.processor.sender.MDNSenderModule;
import org.openas2.processor.sender.SenderModule;
import org.openas2.util.HTTPUtil;

/**
 * Sends an asynchronous receipt through the connectors, which post it to the partner (the gateway has no
 * way out). The address is always the relay of the partner's endpoint; the one the message asks for goes
 * with it, for the connectors to compare: a message never chooses where the gateway connects.
 *
 * <p>The receipt is on the disk before the partner is told that its request went well, and is sent from
 * there: a stop does not lose it, and a partner slow to take it does not keep its message in memory.
 */
public class RelayedMdnModule extends MDNSenderModule {
    private static final String HEADER = "Receipt-Delivery-Option";
    private static final MimeBodyPart NOTHING = nothing();

    @Override
    public void handle(String action, Message msg, Map<String, Object> options) throws OpenAS2Exception {
        if (!msg.isRequestingAsynchMDN() || Message.MSG_STATUS_MDN_RESEND.equals(msg.getStatus())) {
            super.handle(action, msg, options);
            return;
        }
        String relay = msg.getPartnership().getAttribute("mdn_relay");
        if (relay == null) {
            throw new OpenAS2Exception("No asynchronous receipt for this partner" + msg.getLogMsgID());
        }
        String asked = ((AS2Message) msg).getAsyncMDNurl();
        msg.setHeader(HEADER, relay + "?to=" + URLEncoder.encode(asked, StandardCharsets.UTF_8));
        msg.setData(NOTHING); // the content is in the inbox, and the receipt says the rest
        Map<String, Object> queued = new HashMap<>();
        queued.put(ResenderModule.OPTION_RESEND_METHOD, SenderModule.DO_SENDMDN);
        queued.put(ResenderModule.OPTION_RETRIES, "-1"); // the first time is not a second one
        queued.put(ResendModule.NOW, true);
        getSession().getProcessor().handle(ResenderModule.DO_RESEND, msg, queued);
        try {
            HTTPUtil.sendHTTPResponse((BufferedOutputStream) options.get("buffered_output_stream"), HttpURLConnection.HTTP_OK, null);
        } catch (IOException e) { // the partner sends the message again; the intake knows it
            throw new WrappedException(e);
        }
    }

    private static MimeBodyPart nothing() {
        try {
            return new MimeBodyPart(new InternetHeaders(), new byte[0]);
        } catch (MessagingException e) {
            throw new IllegalStateException(e);
        }
    }
}

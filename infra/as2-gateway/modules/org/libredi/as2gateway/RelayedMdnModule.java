// SPDX-License-Identifier: GPL-3.0-or-later
package org.libredi.as2gateway;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import org.openas2.OpenAS2Exception;
import org.openas2.message.AS2Message;
import org.openas2.message.Message;
import org.openas2.processor.sender.MDNSenderModule;

/**
 * Sends an asynchronous MDN through the connectors, which post it to the partner (the gateway has no
 * way out). The address is the partner's as its endpoint says; the one the message asks for goes with
 * it, for the connectors to compare: a message never chooses where the gateway connects.
 */
public class RelayedMdnModule extends MDNSenderModule {
    private static final String HEADER = "Receipt-Delivery-Option";

    @Override
    public void handle(String action, Message msg, Map<String, Object> options) throws OpenAS2Exception {
        if (msg.isRequestingAsynchMDN()) {
            String relay = msg.getPartnership().getAttribute("mdn_relay");
            if (relay == null) {
                throw new OpenAS2Exception("No asynchronous MDN for this partner" + msg.getLogMsgID());
            }
            String asked = ((AS2Message) msg).getAsyncMDNurl();
            if (!asked.startsWith(relay)) { // it does when the MDN is sent again
                msg.setHeader(HEADER, relay + "?to=" + URLEncoder.encode(asked, StandardCharsets.UTF_8));
            }
        }
        super.handle(action, msg, options);
    }
}

// SPDX-License-Identifier: GPL-3.0-or-later
package org.libredi.as2gateway;

import java.util.Map;
import jakarta.mail.MessagingException;
import org.openas2.OpenAS2Exception;
import org.openas2.WrappedException;
import org.openas2.message.AS2MessageMDN;
import org.openas2.message.Message;
import org.openas2.message.MessageMDN;
import org.openas2.processor.BaseProcessorModule;
import org.openas2.processor.msgtracking.BaseMsgTrackingModule.FIELDS;
import org.openas2.processor.storage.StorageModule;
import org.openas2.util.AS2Util;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The last check of a receipt (MDN) before its message counts as delivered (ADR 13, rule 8): signed,
 * with the MIC of the content, naming the message that was sent and saying what became of it, and coming
 * from the partner it was sent to. OpenAS2
 * has checked what the receipt holds by then (its signature with the partner's certificate, its MIC,
 * its disposition), and lets pass what it does not hold; an error here makes the delivery fail.
 */
public class ReceiptModule extends BaseProcessorModule implements StorageModule {
    private static final Logger LOG = LoggerFactory.getLogger(ReceiptModule.class);

    @Override
    public String getModuleAction() {
        return DO_STOREMDN;
    }

    @Override
    public void handle(String action, Message msg, Map<String, Object> options) throws OpenAS2Exception {
        if ("RECEIVE".equals(msg.getOption(FIELDS.DIRECTION))) {
            return; // the receipt of a message we received
        }
        MessageMDN mdn = msg.getMDN();
        String problem = null;
        try {
            if (mdn.getData() == null || !AS2Util.getCryptoHelper().isSigned(mdn.getData())) {
                problem = "it is not signed";
            }
        } catch (MessagingException e) {
            throw new WrappedException(e);
        } catch (OpenAS2Exception e) {
            throw e;
        } catch (Exception e) {
            throw new WrappedException(e);
        }
        if (problem == null && absent(mdn, AS2MessageMDN.MDNA_DISPOSITION)) {
            problem = "it has no disposition";
        }
        if (problem == null && absent(mdn, AS2MessageMDN.MDNA_MIC)) {
            problem = "it has no MIC";
        }
        if (problem == null && msg.getCalculatedMIC() == null) {
            problem = "there is no MIC of the message to compare its own with";
        }
        if (problem == null && !bare(msg.getMessageID()).equals(bare(mdn.getAttribute(AS2MessageMDN.MDNA_ORIG_MESSAGEID)))) {
            problem = "it names another message";
        }
        Deliveries deliveries = Deliveries.current();
        Object from = msg.getPartnership().getReceiverID("endpoint");
        if (problem == null && (deliveries == null
                || !String.valueOf(from).equals(deliveries.endpoint(msg.getAttribute("delivery"))))) {
            problem = "it does not come from the partner the message was sent to";
        }
        if (problem != null) {
            LOG.warn("The receipt of{} does not count: {}", msg.getLogMsgID(), problem);
            msg.setAttribute("receipt_problem", problem);
            throw new OpenAS2Exception("The receipt does not count: " + problem + msg.getLogMsgID());
        }
    }

    private static boolean absent(MessageMDN mdn, String field) {
        String value = mdn.getAttribute(field);
        return value == null || value.isBlank();
    }

    /** A Message-ID without its brackets, which some stations leave out. */
    private static String bare(String id) {
        return id == null ? "" : id.trim().replaceAll("^<|>$", "");
    }
}

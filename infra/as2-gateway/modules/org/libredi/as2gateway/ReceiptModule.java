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

/**
 * The last check of a receipt (MDN) before its message counts as delivered (ADR 13, rule 8): signed,
 * with the MIC of the content, naming the message that was sent. OpenAS2 has verified the signature
 * with the partner's certificate and compared the MIC by then; an error here makes the delivery fail.
 */
public class ReceiptModule extends BaseProcessorModule implements StorageModule {
    @Override
    public String getModuleAction() {
        return DO_STOREMDN;
    }

    @Override
    public void handle(String action, Message msg, Map<String, Object> options) throws OpenAS2Exception {
        if (!"SEND".equals(msg.getOption(FIELDS.DIRECTION))) {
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
        String mic = mdn.getAttribute(AS2MessageMDN.MDNA_MIC);
        if (problem == null && (mic == null || mic.isBlank())) {
            problem = "it has no MIC";
        }
        if (problem == null && !bare(msg.getMessageID()).equals(bare(mdn.getAttribute(AS2MessageMDN.MDNA_ORIG_MESSAGEID)))) {
            problem = "it names another message";
        }
        if (problem != null) {
            msg.setAttribute("receipt_problem", problem);
            throw new OpenAS2Exception("The receipt does not count: " + problem + msg.getLogMsgID());
        }
    }

    /** A Message-ID without its brackets, which some stations leave out. */
    private static String bare(String id) {
        return id == null ? "" : id.trim().replaceAll("^<|>$", "");
    }
}

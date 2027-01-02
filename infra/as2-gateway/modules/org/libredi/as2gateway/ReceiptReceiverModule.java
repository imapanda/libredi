// SPDX-License-Identifier: GPL-3.0-or-later
package org.libredi.as2gateway;

import java.nio.file.Path;
import java.util.Map;
import org.openas2.OpenAS2Exception;
import org.openas2.Session;
import org.openas2.processor.receiver.AS2MDNReceiverModule;
import org.openas2.processor.receiver.NetModuleHandler;

/** The receiver of the asynchronous receipts, behind {@link Front}: a receipt is a few kilobytes. */
public class ReceiptReceiverModule extends AS2MDNReceiverModule {
    private static final long LARGEST = 1 << 20;
    private Front front;

    @Override
    public void init(Session session, Map<String, String> parameters) throws OpenAS2Exception {
        super.init(session, parameters);
        front = new Front(Path.of(getParameter("incoming", true)), LARGEST, false);
    }

    @Override
    protected NetModuleHandler getHandler() {
        NetModuleHandler next = super.getHandler();
        return (owner, socket) -> front.handle(owner, socket, next);
    }
}

// SPDX-License-Identifier: GPL-3.0-or-later
package org.libredi.as2gateway;

import java.nio.file.Path;
import java.util.Map;
import org.openas2.OpenAS2Exception;
import org.openas2.Session;
import org.openas2.message.Message;
import org.openas2.processor.receiver.AS2ReceiverModule;
import org.openas2.processor.receiver.NetModuleHandler;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/** The receiver of the messages, behind {@link Front}. A refused message leaves a line in the log, not a file. */
public class MessageReceiverModule extends AS2ReceiverModule {
    private static final Logger LOG = LoggerFactory.getLogger(MessageReceiverModule.class);
    private Front front;

    @Override
    public void init(Session session, Map<String, String> parameters) throws OpenAS2Exception {
        super.init(session, parameters);
        front = new Front(Path.of(getParameter("incoming", true)), Long.getLong("as2.max_bytes"), true);
    }

    @Override
    protected NetModuleHandler getHandler() {
        NetModuleHandler next = super.getHandler();
        return (owner, socket) -> front.handle(owner, socket, next);
    }

    @Override
    protected void handleError(Message msg, OpenAS2Exception error) {
        Throwable cause = error;
        while (cause.getCause() != null) {
            cause = cause.getCause();
        }
        LOG.warn("A message was refused: {}; from \"{}\" to \"{}\"{}", cause.getMessage(), msg.getHeader("AS2-From"),
                msg.getHeader("AS2-To"), msg.getLogMsgID());
    }
}

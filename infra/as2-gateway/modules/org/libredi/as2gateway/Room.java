// SPDX-License-Identifier: GPL-3.0-or-later
package org.libredi.as2gateway;

import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import org.openas2.OpenAS2Exception;

/**
 * The memory promised to the messages being handled. OpenAS2 holds a message in memory several times
 * over while it signs, encrypts or checks it: a message starts when there is room for that, and waits
 * otherwise, on the disk. Messages received and sent each have their part of the heap, so that a
 * partner that is slow to answer never keeps the others from sending to us.
 */
final class Room {
    /** What OpenAS2 takes before any message, with a few hundred partners. */
    private static final long AT_REST = 64L << 20;
    /** How many times its size a content takes at most: measured with the largest ones, see README.md. */
    private static final int RECEIVED = 6;
    private static final int SENT = 4;
    /** In the order they came: none holds its room longer than it takes to read it. */
    static final Room RECEIVING = new Room(RECEIVED, true);
    /** A small message goes past a large one that waits: a partner may take minutes to answer. */
    static final Room SENDING = new Room(SENT, false);

    private final int copies;
    private final int all;
    private final Semaphore free;

    private Room(int copies, boolean inOrder) {
        this.copies = copies;
        this.all = (int) Math.max(1, (Runtime.getRuntime().maxMemory() - AT_REST) / (RECEIVED + SENT) * copies / 1024);
        this.free = new Semaphore(all, inOrder);
    }

    /** Refuses settings under which the largest message would fill the heap. */
    static void check(long largest) throws OpenAS2Exception {
        long needed = AT_REST + largest * (RECEIVED + SENT);
        if (Runtime.getRuntime().maxMemory() < needed) {
            throw new OpenAS2Exception("The heap is too small for messages of " + largest + " bytes: AS2_HEAP is "
                    + ((needed >> 20) + 1) + "m at least, or AS2_MAX_BYTES lower");
        }
    }

    /** Waits for the room of a content; returns what to give back, or 0 when there is none in time. */
    int take(long content, long seconds) throws InterruptedException {
        int part = (int) Math.min(all, content * copies / 1024 + 1);
        return free.tryAcquire(part, seconds, TimeUnit.SECONDS) ? part : 0;
    }

    void give(int part) {
        free.release(part);
    }
}

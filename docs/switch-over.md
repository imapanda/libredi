# Leaving the EDI provider

From the end of the [shadow pilot](pilot-exit-criteria.md) to the end of the provider's contract.
What is left after the pilot is to change who sends, one partner at a time, in a way that can be
undone.

Until the last step, **the provider keeps running and its contract is in force**: it is the way
back.

What the pilot proved is what it compared, and no more: the files for the ERP, and the interchanges
for the partners whose flows were in the pilot file. A direction or a type of message that was not
compared is not ready for this page: add it to the pilot first.

Two rules hold all the way:

- **One sender and one receiver at a time.** For each partner and each direction, either the
  provider works or Libredi does. The hours when both do are how an order reaches the ERP twice.
- **Libredi takes what it can reach.** When it fetches files from a partner's server or from a
  mailbox, it empties them from the minute the connectors know the endpoint, flow or no flow; a file
  that comes in before its flow fails, and cannot be replayed. So the connectors learn of a partner
  **at the partner's hour**, not before.

## Before the first partner

| # | What | Why |
| --- | --- | --- |
| 1 | Production is a **new installation**, never the pilot's machine with its shadow mode off. Its flows are imported into test there, and the [go-live checklist](go-live-checklist.md) ends with one problem only: no flow is enabled in production | What is queued on the pilot's machine was served by the provider already, and every partner would switch at once |
| 2 | The provider agrees to stop **one partner at a time**, at an hour you choose, to start it again the same day, and to go on then from a number that you give it | Without this, there is no way back |
| 3 | For each partner, the provider says: the identifiers it sends under (UNB), the **highest number** it gave, acknowledgements included, which messages it acknowledges, and how the files travel | Libredi goes on from there, with one series of numbers for each partner |
| 4 | How each partner sends and receives is something Libredi does: it can send to your SFTP gateway, to a server of its own that Libredi reads, or by mail; it can receive on its own SFTP or FTP server, by mail or by webhook ([connectors](connectors.md), [SFTP gateway](sftp-gateway.md)) | A partner that uses [AS2](as2-gateway.md), which has not been tried yet with a partner in production, or that collects its files from the provider's mailbox, stays with the provider for now |
| 5 | You know what else the provider does with your documents: sending invoices to a tax platform, keeping the originals for the years the law asks for | Libredi does neither. Have another service for it before you move the invoices |
| 6 | The ERP has **one folder for each partner and each type of message** that it sends, with an endpoint of its own | A file of the ERP takes the first flow of the folder it comes through: in a shared one, a partner would get the invoices of another |

## The order of the partners

- **One at a time.** The first one has few messages, and someone who answers the telephone. Wait for
  a full week, its busiest day included, before the second. Then several a week.
- **Both directions of a partner together**: its orders and your invoices. Its acknowledgements
  answer what you sent, and yours take numbers of the same series.
- **Never** on the partner's busiest day, before a public holiday, nor in the last days of a month.

## One week before, for each partner

1. **Tell the partner** the day and the hour, and what changes for it: the address (host, port,
   user, its key, the fingerprint of your server), and the address you connect from, when it
   filters. What does not change: your identifiers and the content of the messages. The names of the
   files do change: have both the partner and the ERP accept Libredi's.
2. **Exchange a file in test**, each way, with the partner's own system: it proves the connection,
   which the pilot could not. What test sends says so by itself (UNB 0035), and what production
   sends does not. On your SFTP gateway, the partner has one user for test and another for
   production.
3. **Create the partner in production**, with the same name and the same identifiers as in test.
4. **Create its endpoints in production**, with the names they have in test: the partner's, the
   ERP's, and the one for the CONTRLs. In the api only: **not in `connectors.json` yet**.
5. **Write what the connectors will be told**, in a copy: `connectors.json` as it is, with these
   endpoints, `"environment": "production"` and the id that the partner has in production (and, on
   your gateway, its user). Compare the two with `diff`, and have someone else read it.
6. **Look at the promotion without doing it**: *Review and promote*, in the console. Every check
   passes.

## The day

The times are an example. One person is on the ERP's side, one on Libredi's.

1. **09:00, hold the ERP's exports** for this partner. Nothing leaves for it from now on.
2. **09:15, the provider stops** this partner, once it has sent everything it had. Ask for the
   highest number it gave.
3. **Set the next number** in production, after that one, written the same way (console, *Partners*,
   production, *Change*, *Numbers of the interchanges*). A partner refuses a number that it has
   already, or drops the interchange as a duplicate and says nothing.
4. **09:30, promote the flows** of the partner.
5. **Tell the connectors**, after the promotion and never before: the prepared copy takes the place
   of `connectors.json`, then `docker compose restart connectors`. Their log names no endpoint left
   off, and `scripts/check-go-live.sh` ends without a problem. A folder that Libredi reads on the
   partner's server must hold **nothing that the provider has taken already**: it would go to the
   ERP again.
6. **The partner sends to the new address.** What it sent to the provider before 09:15, the provider
   finishes.
7. **Point the ERP's exports** for this partner to its folder, empty at the start, and let them go.
8. **Look at the first message of each direction** until it is done: in, `delivered` and read by the
   ERP; out, `delivered`, then `acknowledged` if the partner acknowledges. Ask the partner whether
   its system took your first interchange, **and your first acknowledgement**: one that could not be
   delivered does not show on the page of the order, only in `scripts/check-stack.sh`, as a dead
   letter.
9. **11:00 and 17:00, count**: the files that the partner sent, those that the ERP sent, and those
   the console shows for this partner, by direction. No failed message is left, but for the
   acknowledgements of what the provider sent last (`CONTRL_NOT_MATCHED`): note them, and do not
   replay them. Ask the provider whether anything came in for this partner since 09:15.

Count again the next morning.

## What goes wrong

| What you see | What to do |
| --- | --- |
| The partner sends to both addresses | Libredi knows a file it has taken, not one that the provider delivered: the ERP gets the order twice. Look for the number of the order in the ERP before you accept it, and have the partner stop one of the two |
| Files still reach the provider | Have it send them to you as they came. An administrator puts each into the partner's folder that Libredi reads, or posts it: `POST /api/messages?environment=production&partnerId=<id>`, for a partner with one inbound flow |
| The partner refuses your number, or says that it received nothing | Set a higher next number, then replay **what you sent**. Never replay an order for the sake of its acknowledgement, which would give the ERP the order twice: tell the partner |
| `SENDER_NOT_PARTNER` | The interchange names an identifier that is not one of the partner's in production: add it, then replay |
| Messages are `delivered` and never `acknowledged` | Ask the partner what it received before you send anything again |

## Going back

Decide by the clock, not by hope: when the first exchanges are not through **within an hour**, go
back, and try another day. The order of these steps matters: a number or an order is given twice
otherwise.

1. **Hold the ERP's exports** for this partner, and **close its endpoints** in Libredi, which then
   leaves their files where they are. The answer says `"enabled":false`; do not wait for an alert to
   know it:

   ```bash
   curl -sSf -X PATCH -H @.auth -H 'content-type: application/json' -d '{"enabled": false}' \
     http://127.0.0.1:8080/api/environments/production/endpoints/<id>
   ```

2. **Tell the partner** to send to the old address from now on.
3. **Wait** until none of its messages is between two states: each is `delivered`, `acknowledged` or
   `failed`. One that is `mapped` is still being sent, and is tried again while the partner's server
   does not answer ([queues](operations.md)): the provider must not send it as well.
4. **Read the next number** of the partner, in the console: it does not move any more. The provider
   goes on from it.
5. Give the provider the **failed** ones only (*Download the file*, on the page of each). An order
   that Libredi answered with a rejection is the partner's to send again.
6. **The provider starts** the partner again, and the ERP's exports go to it.
7. Take the endpoints out of `connectors.json`, and restart the connectors. From now on, replay
   nothing of this partner in Libredi, and send no dead letter back to its queue.

The next attempt begins at the provider's new highest number.

**After some days**, the way back is the same, with more to settle:

- It is there only as long as the provider keeps the partner ready: its account, its mapping, its
  archive. Agree on how long with it, and ask nothing of it that would undo this before the end of
  the contract.
- The acknowledgements of what Libredi sent last come to the provider, which does not know these
  interchanges. Have it send them to you: they say what the partner has.
- Look in the ERP for what Libredi delivered in those days: the provider has never seen it, and a
  correction or a cancellation that refers to it will come through the provider.
- The partner changes its address again: give it the same week of notice, unless nothing works.

## The end of the contract

When every partner has been through an end of month without going back:

1. Give notice, in writing, with the date: read the notice period before, and count from it.
2. Take back what the provider has: a full copy of its archive, for as long as you must keep it; the
   passwords and keys of the partners it connected to, which are then changed; your identifiers in
   its directory or its network.
3. Have each partner take the provider's addresses and keys out of its systems.
4. [Close the pilot](pilot.md#stopping): its machine holds copies of real files.
5. Write down when each partner switched, and who decided.

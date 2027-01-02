# Leaving the EDI provider

From the end of the [shadow pilot](pilot-exit-criteria.md) to the end of the provider's contract.
The pilot proved that Libredi writes what the provider writes. What is left is to change who sends,
one partner at a time, in a way that can be undone within the hour.

Until the last step, **the provider keeps running and its contract is in force**: it is the way
back.

## Before the first partner

| # | What | Why |
| --- | --- | --- |
| 1 | Production is ready: the [go-live checklist](go-live-checklist.md) ends without a problem, on the machine that will carry the traffic | The pilot's machine is in [shadow mode](pilot.md#shadow-mode), and sends nothing |
| 2 | The provider knows, and agrees to stop **one partner at a time**, at an hour you choose, and to start it again the same day | Without this, there is no way back |
| 3 | For each partner, the provider says: the identifiers it sends under (UNB), the **last number** it gave, which messages it acknowledges, and the address it delivers to | Libredi goes on from there |
| 4 | You have a copy of what the provider archived, and you have read how long you must keep it | Invoices are kept for years, and the provider's archive closes with the contract |
| 5 | You know the notice period of the contract, and have not given notice yet | |

## The order of the partners

- **One at a time.** The first one has few messages, and someone who answers the telephone. Wait for
  a full week, its busiest day included, before the second. Then several a week.
- **Both directions of a partner together**: its orders and your invoices. Its acknowledgements
  answer the interchanges you sent, and yours have numbers of the same series.
- **Never** on the partner's busiest day, before a public holiday, nor in the last days of a month.

## One week before, for each partner

1. **Tell the partner** the day and the hour, and what changes for it: the address (host, port,
   user, its key, the fingerprint of your server, or the URL), and the address you connect from,
   when it filters. What does not change: your identifiers and the content of the messages.
2. **Exchange a file in test**, each way, with the partner's own system: it proves the connection,
   which the pilot could not.
3. **Create the partner in production** with the same name and the same identifiers as in test, and
   its endpoints ([partner onboarding](partner-onboarding.md)).

## The day

Times are an example. Two people, one on the ERP's side, one on Libredi's.

1. **09:00, hold the ERP's exports** for this partner. Nothing leaves for it from now on.
2. **09:15, the provider stops** this partner, once it has sent everything it had. Ask for the last
   number it gave.
3. **Set the next number** in production, after that one, written the same way (console, *Partners*,
   production, *Change*, *Numbers of the interchanges*). A partner refuses a number that it has
   already, or drops the interchange as a duplicate and says nothing.
4. **09:30, promote the flows** of the partner (console, *Review and promote*). They run at once.
5. **The partner sends to the new address.** What it sent to the provider before 09:15, the provider
   finishes: nothing is sent again.
6. **Point the ERP's exports** for this partner to Libredi's folder, and let them go.
7. **Look at the first message of each direction** until it is done: in, `delivered` and read by the
   ERP; out, `delivered`, then `acknowledged` if the partner acknowledges. Ask the partner whether
   its system took the first one: that is the only proof there is.
8. **17:00, count**: what the partner sent, what the ERP sent, and what the console shows, by type.
   No failed message is left.

The next morning, count again, and ask the provider whether it received anything for this partner
since 09:15. If it did, the partner still sends some of its files there.

## What goes wrong

| What you see | What to do |
| --- | --- |
| The partner sends to both addresses | Libredi recognises a file it has already, not one that the provider delivered: the ERP gets the order twice. Look for the order's number in the ERP before you accept it, and have the partner stop one of the two |
| Files still reach the provider | Have the provider send them to you as they came, and put them in by the partner's endpoint |
| The partner refuses your number, or says that it received nothing | Set a higher next number, and replay the message |
| `SENDER_NOT_PARTNER` | The identifier of the interchange is not one of the partner's in production: add it, then replay |
| Messages are `delivered` and never `acknowledged` | Ask the partner what it received before you send anything again |

## Going back

Decide by the clock, not by hope: when the first exchanges are not through **within an hour**, go
back, and try another day.

1. Hold the ERP's exports for this partner again.
2. In the console, note the **next number** of the partner, and the messages that failed or are not
   done.
3. Give the number to the provider: it goes on **after Libredi's last one**. Then it starts the
   partner again.
4. The partner sends to the old address, and the ERP's exports go to the provider.
5. What Libredi delivered stays delivered. Send only what was not, by the provider, one message
   after the other, once you have checked with who should have received it.

Nothing has to be switched off in Libredi: without files, its flows for this partner do nothing. The
next attempt sets its numbers again, after the provider's.

## The end of the contract

When every partner has been through an end of month without going back:

1. Give notice, in writing, with the date.
2. Take back what the provider has: the last copy of the archive, the passwords and keys of the
   partners it connected to (have them changed), and your identifiers in its directory or network.
3. Have each partner remove the provider's addresses and keys from its systems.
4. [Close the pilot](pilot.md#stopping): its machine holds copies of real files.
5. Write down when each partner switched, and who decided.

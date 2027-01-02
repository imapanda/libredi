# The console

The web console of Libredi, page by page: what each page is for, who sees it, and how to do the
usual things. It is in English and in French (the language menu), follows the light or dark theme
of the system or the one you choose, and works with the keyboard and screen readers
([accessibility](accessibility.md)). It describes the console of the release candidate
v1.0.0-rc.1.

The console reaches the API with the token you sign in with: what you see and what you may change
depend on its **role**.

| Role | In the console |
| --- | --- |
| **Read-only** (`viewer`) | Dashboard, messages, partners, endpoints, flows, mappings and alerts, without the forms. Only an administrator reads the path of a web address in an endpoint's or an alert's settings (often its credential) and the addresses an alert's email goes to |
| **Operator** (`operator`) | The same pages, the replay of a message of test (#370), acknowledging an alert in test, the connection test of an endpoint, and *Validate a sample* |
| **Administrator** (`admin`) | Everything: the forms of partners, endpoints and flows, promotion to production, the replay of a message of production, *Audit log*, *Usage* and *API tokens* |

The API checks the same role on every call ([development guide](development.md)): a page hidden
from a role could not do anything for it anyway.

## Sign in

Paste an **API token** and sign in. An administrator creates tokens on the *API tokens* page. The
first one, on an installation made by `install.sh`, is in the file `first-admin-token`
([install](install.md#sign-in)): the install used the bootstrap token of `.env` to create it, which
revoked the bootstrap token, so pasting `LIBREDI_ADMIN_TOKEN` answers *This token is unknown,
revoked or expired*. On a development stack, the bootstrap token is the first one
([development guide](development.md)).

- **Stay signed in on this device** keeps the token in this browser until it expires, for 30 days
  at most. Without it, the token is forgotten when the tab closes. Check it only on a device that
  is yours: anyone using it acts with your token.
- *This token is unknown, revoked or expired*: ask an administrator for a new one.
- *Your session has ended*: the token expired or was revoked while you worked; sign in again.
- *The API cannot be reached*: you stay signed in; *Try again* once the API is back.

On every page:

- **The environment** chosen on a page is the one of the next pages, in this tab.
- **What was read stays** when it cannot be read again: a list keeps what was loaded and chosen in
  it, and says that it may be out of date.
- **A long list** of partners, endpoints or flows (more than 10) has a field that finds lines by
  name, by identifier, by partner or by message, without case nor accents, and shows a hundred
  lines at a time.
- **The times** are those of the browser, whose zone the foot of the page gives; the alerts sent by
  email or webhook give theirs in UTC.
- **Signing out** of a token kept on the device signs out the other tabs that had it; of a token of
  one tab, that tab only.
- **A form that was changed** (a partner, an endpoint, a flow, the alert settings) asks before it is
  left for a link, another environment or the sign-out. Only the fields you changed are saved: the
  others stay as they are now, even when someone changed them while the form was open. The settings
  of an endpoint or a flow count as one field.
- **An error of a page** stops that page only: it says so, with a button to load it again, and the
  navigation goes on working.

An error of the API itself gives the id of the request: the log lines of the API have
it (`reqId`), so the cause can be found in them.

## Dashboard

Who you are signed in as (the name and role of the token), and whether the API is ready: when it
is not, the dashboard says which check fails (the database, for example). Everyone sees it.

**What waits for a person** comes first: for each environment of the token, production before
test, how many messages are to take in hand and how many someone has acknowledged, with a link to
the *Alerts* page of that environment. It is read again every five minutes.

**Messages of the last 7 days** (#120), per partner and state, in the environment chosen (test
first): one row per partner by name, and one for the messages from the ERP; a column per state
that has messages, and the total. Failures are marked. Each count of a partner leads to those
messages in the list, from the start of the first day counted. It refreshes every minute (`GET /messages/counts`).

### The getting-started guide

An administrator whose token has the test environment sees a guide below what waits for a person,
until it is hidden. Five steps take an empty installation to production, one at a time: the next one
is marked as the current step, and the later ones say they come after the previous step. Once every
step is done, they are folded.

1. **A partner**: a name and one identifier in test; with a token that has production, *Also create
   the partner in production* adds its own identifier there, because partners are per environment.
   A partner of that name made by an earlier try is kept; one with other identifiers is another
   partner, and the guide asks for another name.
2. **Two endpoints**: the partner's (its account on the SFTP gateway, or its remote server that the
   connectors poll) and the ERP's, with no partner (the folder the ERP reads or writes). They need
   settings and secrets, so the step links to the Endpoints page.
3. **A flow from an example**: choose a bundled example (orders to CSV, inbound; CSV to DESADV,
   outbound), the partner, the partner's endpoint and the ERP's. The destination is required: the
   ERP's endpoint for an inbound flow, the partner's for an outbound one. So is the ERP's endpoint
   of an outbound flow, its source: a file of the ERP finds its flow by the endpoint it came
   through. The guide adds the mappings, or reuses the ones of the same name and their latest
   version when the document is the same. It then creates the flow in test, with what
   `libredi flow import` stores: the directory of the partner's message (`D.96A`), the example's
   ERP format and, outbound, its envelope in the flow's settings, so the worker can run it at
   once. A click again after a lost answer updates that flow instead of making a second one.
4. **A test message**: inbound, *Send the example file* posts the first file of the example to
   the intake of test as the flow's partner's, with the partner's own identifier (its GLN, or
   else its first one) as the sender of the interchange: the worker refuses any other sender.
   It uses an idempotency key kept until the file is received, then links to the message, whose
   page says what happened to it or why it failed. The same file sent again is a duplicate, which
   nothing processes: the step says so and links to the first message, to replay it. Outbound,
   the file is the ERP's, and the intake records every file it is sent as a partner's: the guide
   offers the file to download and names the ERP's endpoint to put it in, the flow's source. When
   the last test message failed, the step says so and links to it.
5. **Promotion to production**: *Review and promote* opens the promotion page of the flow. A token
   without production sees that production is for an administrator of production.

A step is done when the data of the test environment says so, not because a flag was set, so the
guide is right after a reload and when a step was done from another page:

- a partner exists;
- an endpoint of a partner and one of the ERP exist;
- a flow exists;
- a message was delivered or acknowledged, not only received, and not failed;
- with production, production has a flow.

A done step says *Done* and links to the thing. After an action, the focus moves to the heading of
the next step.

*Hide this guide* (also offered once every step is done) is remembered by this browser only; the
dashboard then shows *Show the getting-started guide*, which brings it back. Operators and
read-only users do not see the guide.

## Messages

Every file Libredi received, newest first: when, the file, the partner, the state and the size.
Everyone sees it.

- **Filters**: the environment (test or production), the state, the partner by its name (among
  those of the environment chosen), a period, or a part of a file name or the start of a message
  id; *Show* applies them, and *Show more* loads the next page. The days of the period are those of
  your browser's time zone: *Received from* starts at your midnight, and *Received before* stops at
  the midnight that starts its day.
- **The address holds the filters** (`/messages?environment=production&state=failed`): reload it,
  keep it, send it to a colleague, and find the same list on the way back from a message. *Show*
  with the same filters reads the list again, for what came since.
- **States**: *Received*, *Duplicate* (the same file was already received: recorded, never
  processed), then, as the worker takes it through its pipeline, *Parsed*, *Validated*, *Mapped*,
  *Delivered*, *Acknowledged*, or *Failed*.
- **Why a message failed**, under its state: a few words in the language of the console (the
  title of the catalogue of [validation errors](validation-errors.md), of a mapping failure, or of
  the worker's own codes such as `PROCESSING_STOPPED`), or the worker's sentence for a code the
  console does not know.
- Open a message by its file name.
- **Replay several messages** (#124): those who may replay in the environment of the list
  (operators in test; admins of production there) get a box on each failed, delivered or
  acknowledged message, and one to select every such message shown. A file whose interchanges
  were partly received has none: it is replayed from its own page, once confirmed.
  - **Limit**: one action takes 100 messages at most; selecting all keeps the newest 100, and
    says so.
  - **Choice**: the versions each message's flow runs now (the default), or one mapping version
    for all; and a reason. When a delivered message is
    selected, a box confirms that its files will be delivered again.
  - **Confirmation**: *Review the replay* sends nothing. It shows where, how many and which files,
    with the mapping and version; only *Replay now* sends. Another list, or another filter, closes
    it.
  - **Outcome**: each message is replayed as a new message linked to its original, or refused
    with the reason of the api (a message that moved on meanwhile, a draft in production). The
    others go on. The page lists each outcome, with a link to each new message.
  - **Retries**: the action has its own key, so sending it again gives back the replays it made
    instead of making new ones. When no answer comes, the page says that the outcome is not
    known: the same order, sent again, keeps its key, also after a look at other pages.
  - **Audit log**: each replay, and the action with its messages and replays
    (*Messages replayed together*).
  - **Api**: `POST /environments/{environment}/messages/replays`, 30 actions a minute per token
    at most.

### The detail of a message

Everyone sees it; a token sees only the messages of its environments (#122).

- **The facts**: its id, environment, direction, partner, the endpoint it came through, state, size
  and SHA-256. While the worker has the message in hand, the page reads its state and its history
  again by itself, every 3 seconds at first and then less and less often. A duplicate
  links to its original, a replay to the message it repeats, and a replayed message to each of
  its replays, with their state. **Processed with**: the flow and the mapping versions (`name vN`)
  of its move to *Mapped*; for a replay, **Replayed with**: the versions it was given. Each move
  of *What happened* and each output name their versions the same way (#478, #492).
- **Why it failed**: the error the worker recorded, in plain language, with its code. When the
  file failed validation, *See where in the file* opens the file at its problems. It says what to
  do: fix the cause, then replay the message, since the same file sent again is only recorded as
  a `duplicate` of it. A file one of whose interchanges was processed before, or is in it twice
  (`INTERCHANGE_RECEIVED_ALREADY`) is the exception: a replay would deliver those again, so the page
  asks the partner for the new ones, and the replay has to be confirmed. A file refused for its
  sender (`SENDER_NOT_PARTNER`) also shows the sender its interchanges name (UNB, with its
  qualifier), read from the file in the browser, to add to the partner's identifiers if it is
  theirs.
- **Replay** (#370): a failed, delivered or acknowledged message, or a duplicate whose orders you
  looked at and found new, is replayed as a new message from the same file, linked to it, with a
  reason, and with the mapping versions its flow runs now (the default, #439) or a mapping version
  chosen. A message that had no flow runs the one that handles it now; when several could, the
  panel asks which one (#680). A message whose processing stopped (`PROCESSING_STOPPED`: the
  worker gave up after its retries) says so, and is sent back this way once the cause is fixed.
  Operators replay in test; in production, admins of production, with promoted versions only.
  Replaying a delivered message, or one whose replay went through, delivers its file again, which
  the panel asks to confirm and the api requires (`deliverAgain`). The original keeps its state and
  history, and the replay is in the audit log.

Four tabs follow; the arrow keys, Home and End move between them.

- **What happened**, oldest first, each with its time:
  - the reception;
  - every move between states, with the component and the mapping versions, and the error of a
    move to *Failed* as it was then;
  - each output written and each file delivered;
  - each replay, linked.
- **File as received**, segment by segment, with the byte of the file where each starts, whatever
  its character set, and *Download the file*. Only the first 2,000 segments are shown.
  **Problems** (#335) explains each problem in
  plain language: what is wrong, a link to its segment (the row is marked), what was expected
  and found, and what to do, from the catalogue of [validation errors](validation-errors.md):
  - once the worker has validated the file with the rules of its flow, the first ten problems it
    found and how many there were;
  - before that, the check of the browser, which has no registry of the directory: the file can
    be read, its character set, and its envelopes.
- **Documents**: each document of the file in its two forms, side by side, as trees to unfold,
  each with *Download*. Inbound, the EDIFACT message read from the file and the canonical
  document the mappings gave; outbound, what the ERP format read from the ERP file (its rows, or a
  canonical document when the file holds one: the one that a mapping makes on the way is not kept)
  and the EDIFACT message the mappings wrote. A form a step did not make says so. A document is loaded
  when opened.
- **Outputs**: each run of the mappings, with its files, their size and when each was
  delivered; *Show* displays a file as text, *Download* saves it.

The api gives what the page shows: `GET /messages/{id}/history` and, for one document or output
file of the message, `GET /messages/{id}/files/{sha256}`. The history names what processed the
message (#452):

| Field | What it holds |
| --- | --- |
| `processedWith` | The flow (`id`, `name`) and the mapping versions of the last move to `mapped`, and when; null until the message is mapped |
| `transitions[].mappings` | The versions each move ran with |
| `outputs[].mappings` | The versions that made each output |
| `replayedWith` | A replay: the versions it was given when it was replayed, which it runs instead of its flow's; null for a message that is not a replay |

Each version is `{ versionId, mappingId, name, version }`: the version `version` of the mapping
`mappingId`, named `name`, which `GET /mappings/{mappingId}/versions/{version}` reads.

## Partners

The trading partners of one environment and their identifiers (GLN, SIRET, DUNS, EDIFACT or X12
identifiers, with their qualifier). Everyone sees those of their token's environments; an
administrator creates and changes them there.

Each environment has its own partners, because their identifiers decide which partner a file
comes from: an administrator of test never sees nor changes the partners of production. The same
partner in test and production is two partners with the same name. A partner reaches production
with the promotion of its first flow, which copies it there with its identifiers, unless production
has a partner of this name: that one is used, and not changed.

- *New partner*: a name, then *Add an identifier* for each one. A GLN has 13 digits, a SIRET 14:
  the form says so before saving. Give every identifier the partner sends under, with its
  qualifier: an inbound file is processed only when the sender of its interchanges (UNB) is one of
  them, and is refused otherwise
  ([`SENDER_NOT_PARTNER`](validation-errors.md#sender_not_partner)). Two partners of an
  environment cannot have identifiers one sender could carry: the same value with the same
  qualifier, or with no qualifier on either side, whatever the scheme. A sender that identifiers
  recorded before this rule name for two partners is refused
  ([`SENDER_AMBIGUOUS`](validation-errors.md#sender_ambiguous)), until each has its own.
- **Id**: the number the configuration of the connectors names a partner by (`partner`,
  `sftpGateway.partners`).
- *Change*, on a row, to rename a partner, change its identifiers, or make it inactive.
- How to bring a new partner in, step by step: [partner onboarding](partner-onboarding.md).

### Numbers of the interchanges

Each interchange to a partner, acknowledgements (CONTRL) included, has a control reference (UNB
0020): the number after the last one, for this partner and this environment. Nobody has to set it:
the first one is number 1.

**Set it when another EDI provider sent this partner interchanges before**: the partner has those
numbers already, and refuses a number a second time, or takes the interchange for a duplicate and
drops it without a word. *Change*, on the row of the partner, shows *Numbers of the interchanges*
(administrators):

1. Find the last reference that the partner received: in the provider's last interchange (the
   fifth value of `UNB`, and the last one of `UNZ`), or ask the partner.
2. Write it the same way, with the number after it: for `IC004711`, *Prefix* `IC`, *Digits* `6`,
   *Next number* `4712`. The page shows the reference of the next interchange. Leave a margin when
   the provider may still send some (`5000`), unless the partner checks that no number is missing.
3. Save **before the first interchange leaves**. In production, that is before the promotion of the
   partner's first flow, which runs at once: with a token of production, create the partner there
   first, with the same name **and the same identifiers** as in test. The promotion finds it by its
   name and leaves it as it is. The page of the promotion says so while nobody set the numbers.

Until an interchange is numbered, the numbers can be changed in any way. After that, they only go
forward, and the prefix and the digits may still change (never back to a prefix used before, whose
numbers the partner may have). When the next number no longer fits its
digits, nothing leaves for this partner until it has more: the page shows no reference, and
[`scripts/check-go-live.sh`](go-live-checklist.md#6-partners-flows-and-tokens) says so.

Test has numbers of its own. A partner that receives both test and production interchanges in one
place may mistake one for the other: give test another prefix, such as `T`.

## Endpoints

How files travel, per environment: an SFTP folder where a partner pushes, a remote SFTP or FTP
server, AS2, an HTTP webhook, a mailbox, a local folder. Each belongs to a partner or to the ERP.
Everyone sees them; an administrator creates them.

- Choose the environment, then *New endpoint*: a name, the kind, the partner (or the ERP), and its
  settings. *Change*, on a row, changes the name, the settings, and whether files are received
  through it; the kind and the partner stay.
- **Id**: the number the configuration of the connectors gives the endpoint (`id`), which a stored
  secret needs.
- **Settings** (#587): the form offers those the connection test reads for the kind (the server,
  the port, the user, the password or the key, the host key, the folder), and *Largest file
  accepted* (`maxFileBytes`). Each is saved in the type the connectors take: a port is a number.
  *Other settings* takes any other one, [those of AS2](as2-gateway.md#adding-a-partner) among them:
  a text, a number, a yes or no, a secret by its name, or a list or object in JSON. The form says
  which settings the connection test still needs.
- **They are not the configuration of the connectors**: files are transferred with
  `connectors.json`, which names the endpoint by its name ([connectors](connectors.md)). Change
  both.
- **Settings never hold a password or a key**: the form asks where the secret is (sealed here, a
  variable or a file of the connectors) and its name there. A setting named like a secret
  (`password`, `apiToken`) with a value is refused, and such settings are shown *(hidden)*. After
  an endpoint is saved with a sealed secret that is not stored yet, the panel that stores it opens.
- **Secrets** (#397): an administrator stores a password, a private key or a webhook secret of an
  endpoint in its *Secrets* panel. It is sealed at once and never shown again, to anyone; the panel
  lists which fields are set, to which sealing key and since when. The settings name it as
  `{"stored": "password"}`, and the connectors use it from their next restart
  ([the sealing keys of the secrets](operations.md#the-sealing-keys-of-the-secrets)).
- **Test the connection**: the connectors test an endpoint step by step (name, network, TLS or
  SSH host key, sign-in, listing, writing) and say which step fails (#349, #357).
- The transports themselves: [connectors](connectors.md) and the [SFTP gateway](sftp-gateway.md).

## Flows

A flow is a partner, a direction and a message (type and version), with its
acknowledgement, its source and destination endpoints, and its chain of mappings, each at a
version. Everyone sees them; an administrator creates them, **in test only**.

- Each flow says what its message is in words next to its code: `RECADV`, a receiving advice.
- *New flow*: the partner, the direction (inbound or outbound), the message type (in capitals,
  such as `ORDERS`; the form suggests those of the reference flows) and its directory (`D.96A`),
  the acknowledgement (none or CONTRL, with the endpoint the CONTRLs go to) and the source and
  destination endpoints.
  Then what the worker runs (#734):
  - **the chain of mappings**, each at a version, in the order they run: one for a file of a
    partner, two for a file of the ERP;
  - **the ERP format**, the layout of the ERP's file, typed or taken from the format file of a
    flow's folder ([`contracts/erp-formats`](../contracts/erp-formats/README.md));
  - **the envelope** of an outbound flow: your identifier, the partner's, the character set.
- *Change*, on a row, changes all of it but the partner, the direction and the message.
- **What a flow still needs** is said in the form and in the list: a flow may be saved before it has
  everything, and the worker fails the messages of a flow it cannot run
  (`FLOW_NOT_CONFIGURED`). An outbound flow needs its source endpoint too: a file of the ERP finds
  its flow by the endpoint it comes through.
- *Disable* stops a flow of test, after a question: the files received until it is enabled again
  are recorded without a flow and fail. Replay them once it is enabled. The list shows which flows
  are disabled.
- **In production, flows are not edited**: they arrive by promotion from test. An administrator of
  production can stop one at once, and start it again, with the api
  (`PATCH /api/environments/production/flows/<id>` with `{"enabled": false}`, #782). To stop all
  that a partner sends through an endpoint, disable the endpoint instead (*Change*, on the Endpoints
  page): its files wait where they are, and come in once it is enabled again
  ([what is turned off takes no file](operations.md#what-is-turned-off-takes-no-file)).

### Promotion to production

*Review and promote*, on a flow of test, opens its promotion page (administrators):

1. **The differences with production**, field by field: the endpoints, the rules, the mappings
   and their versions, each setting that changes by its path
   (`format.files[name=orders.csv].encoding`), then what changes in each mapping: its fields, with
   their confidence and their order (the one of the output), each entry of its lookup tables, its
   fixtures, its notes and the rest. Of a long list, the first 200 are shown, and a button shows
   them all. A flow not yet
   in production is created by the promotion. A version that cannot be loaded is said, and the
   flow cannot be promoted then.
2. **The checks**: the fixtures of every mapping are run, and no field may have low confidence.
   *Check again* after a fix.
3. **Promote**, after a confirmation: production then uses this flow, and its mapping versions
   are frozen. A flow that is disabled in test is disabled in production too, which the page says
   before and after. When no answer comes, the comparison is read again: it says what production
   has. If a check fails, the promotion is refused and nothing changes: the page says which
   fixture fails or which field to review.

## Mappings

The mapping editor: review and adjust a mapping, often drafted by an AI assistant, and see its
fixtures run as you change it. Everyone can open it: it works on a file of your device, and changes
nothing on the server.

- *Open a mapping file* (a `.mapping.yaml`) or *Open the example*, then *Download* when it is done.
  While there are changes that were not downloaded, the console asks before another mapping is
  opened, another page is shown or you sign out, and the browser asks before the tab is closed.
  The text of a fixture that is not valid JSON yet is such a change: it is not in the download.
  The editor does not save to the API: the API stores mappings and their versions (`/mappings`),
  and `libredi flow import` creates them from a flow's folder
  ([partner onboarding](partner-onboarding.md)), so put the downloaded file in the flow's folder
  and import it again.
- **The fields**: each with its expression, its confidence (high, medium, low or not given), where
  the specification describes it, and a note. *Show only the fields with low confidence* lists
  those a person must review.
- *Edit* a field: its JSONata expression, with colours, and the place of an error marked with its
  line and column; the functions a mapping may not call are refused as the translator refuses them.
  Change the confidence, the specification and the note in the same panel.
- **Completion** (#337): as a path is typed, or on Ctrl+Space, the names the input of
  the first fixture has at that place (segments, groups, elements, components); arrows to choose,
  Enter or Tab to insert, Escape to close.
- **The preview**: each fixture runs in the browser with the code of the translator, and the
  differences with what it expects are listed path by path, those on a field of low confidence
  marked. Edit the input or the expected output of a fixture, or *Use the output as the expected
  output*.
- The language of expressions: the [mapping reference](mapping-reference.md); the format of the
  file: [`contracts/mapping`](../contracts/mapping/README.md).

## API tokens

Administrators only. The tokens of people and programs, with their role, their creation and
expiry dates, and whether they are revoked.

- **Create a token**: a name (who or what uses it), a role, its environments (test only by default;
  production is needed to promote a flow), and how many days it lasts (90 if left empty). The token
  is shown **once**: *Copy the token*, give it to its user, then *I have copied it*. Only a hash of
  it is kept.
- **For an AI assistant**: tick the box. Whatever its role, such a token changes nothing in
  production, promotes nothing, and manages no token and no secret; its calls are in the audit log
  ([remote MCP server](mcp-remote.md)). It is an assistant's for good: a token made without the box
  is replaced by another, then revoked.
- **Replace** a token before it expires, or to change a secret: a new one is made with the same
  name, role and environments, for as many days, and shown once. The old one works for 24 hours
  more, the time to give the new one to its user, and is then refused
  (`POST /tokens/{id}/rotation`). Copy the new one before you replace another: it is shown once.
- **Revoke** a token that is no longer used, or that may have leaked. The last active admin token
  cannot be revoked.
- A lost admin token: `scripts/new-admin-token.sh` writes a new bootstrap token
  ([development guide](development.md)).

## Alerts

Everyone sees it; it shows the environment chosen (production first, when the token has it), which
the address holds (`/alerts?environment=production`).

**What waits for a person** lists the messages of that environment that need someone now: failed,
stuck in a step, or delivered and not acknowledged in time, oldest first, with the message (a link
to it), the partner, since when, why (the error's code and sentence) and whether someone is on
it. The list is read again every minute, for the messages received in the last 9 days. When there are
more than it shows, it says so, and each kind has its share: a failure is never hidden behind the
messages that wait for an acknowledgement. A message sent before the upgrade that records whether an
interchange asked for an acknowledgement (migration 0038) is listed when none came, whether it asked
or not. It uses the thresholds saved through the API, or else
the default ones (failed, or in a step for 60 minutes; no acknowledgement check), which may differ
from those of the worker's file.

Operators in test, and admins of production in production, press **Acknowledge** on a row, with an
optional note; the row then reads "Acknowledged by" the token and the date, and the audit log has
`alert.acknowledge`. Viewers see the list without the button. Acknowledging stops nothing: the
worker's alerts go on, and the acknowledgement tells the team that someone is on it.

**Where the alerts are set**: the page says it. The worker sends the alerts,
by email and by signed webhook, once per incident and channel, with each environment's settings:
those saved through the API, which every sweep reads, or else those of `alerts/alerts.json` of the
configuration folder, which it reads when it starts ([operations](operations.md#alerts)). It
alerts on a `failed` message, a message `stuck` in a step, and a `missing-acknowledgement`;
certificates and host keys about to expire are in the logs of the connectors and their gauge
([operations](operations.md#a-certificate-or-a-host-key)), not in these alerts.

**Saved for this environment** shows the settings saved through the API: when, what alerts, and
each channel with the endpoint of the connectors that sends it; or that none were saved, and the
file is used. Administrators change them there (#548):

- **When to alert**: a failed message, a message that stays in a step for so many minutes, a
  delivered message with no acknowledgement after so many minutes (empty for never), and the
  address of the console the alerts link to.
- **Where alerts go**: up to 10 channels, an email (addresses, one per line) or a webhook (its
  URL), each with the **endpoint of the connectors that sends it** (an `smtp` endpoint, a
  `webhook` endpoint), which holds the server, its credentials and the webhook's signing secret:
  the console asks for no secret. Saved with no channel, the environment's alerts are off.
- **Save**: the worker uses them from its next sweep, within a minute, instead of its file; the
  audit log has `alert-settings.save`.
- **Send a test alert**: the next sweep sends an alert of kind `test` to each saved channel,
  through the connectors, like any alert (`alert-settings.test` in the audit log). Save first: it
  goes to the saved channels.

## Audit log

Administrators see who did what and when (#344, #345): tokens created and revoked, partners,
endpoints, mappings and flows changed, promotions (refused ones too), alerts acknowledged, alert
settings saved through the API (#548), and every call of an AI assistant through the remote MCP
server. Filter by action, environment, token or channel (console, API, MCP); refused actions are
marked. Nothing secret is kept: no password, no setting value, no file content. The log is in the
database (`api.audit_log`, #468): it survives restarts and upgrades, every replica of the api
writes to the same one, and the api can only add to it. An administrator sees the entries of its
environments, those of the tokens it can list, and those of no environment (mappings); an MCP
read by id, which names no environment, only if it has every environment. What the database
would refuse in an entry (a NUL in an argument, details over 16 KB) is replaced, never the entry
itself.

**Every write of the api is in it**, or says in the contract why it is not (`x-libredi-audit`):
every file received is an entry (`message.receive`: who sent it, its hash and size, never its
content), kept apart from the changes so that a flood of files never pushes one out; a promotion
check changes nothing.
`services/api/src/audit/coverage.test.ts` fails on a write that declares neither, and shows each
action recorded. An admin sees the entries of its environments.

## Samples

Operators and administrators, with the test environment. *Validate a sample* checks an EDIFACT
file of 1 MiB at most as Libredi would on reception, against the directories installed and, if
chosen, a partner's overrides ([partner overrides](partner-overrides.md)), without keeping it:
nothing is recorded, sent or processed. The result lists each problem with its line, column and
segment, in plain words ([validation errors](validation-errors.md)), and says what was checked
(the envelopes only when no directory is installed). The directories are the registries of
`config/registries` ([install](install.md#first-partner-over-sftp), step 6), which the api reads when
it starts. Compose gives it no overrides, so the list of them is empty: try a file with the
partner's rules with `libredi convert`, which reads those that the flow names.

## Usage

Administrators only. What the installation did, counted per day (UTC), environment and direction,
over a period: files received, duplicates, delivered, failed, bytes archived and translation time,
and, for 1,000 files received, the bytes archived and the time of translation. Counters only:
nothing about partners or files. It measures, for capacity planning; it bills nothing
(`GET /usage`, [development guide](development.md)).

## About and licences

Every page, the sign-in page included, ends with a footer: SFTPGo's attribution, a link to the
source of the SFTPGo version in use, a link to the source of Libredi, and, once signed in, a link
to the **About and licences** page (`/about`). That page gives Libredi's licence (AGPL-3.0-only)
and source, and SFTPGo's attribution, licence, additional terms and source, as SFTPGo's terms ask
([SFTP gateway](sftp-gateway.md#attribution-and-source)). A deployment that changes Libredi
links its own source instead (`services/web/src/licences.ts`).

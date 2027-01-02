# The AS2 interoperability matrix, as measured

Written by `matrix.py` on 2027-01-02; do not edit. The gateway of `infra/as2-gateway` (OpenAS2
4.15.0), partners: openssl, go, phase2, mendelson. 109 of 109 cases ended as expected.

## Partner to gateway

| | Partner | Case | Expected | Outcome | ms |
| --- | --- | --- | --- | --- | --- |
| ok | openssl | sync MDN | signed MDN with the right MIC, content stored | acknowledged, content identical | 2489 |
| ok | openssl | async MDN | signed MDN with the right MIC, content stored | acknowledged, content identical | 2282 |
| ok | openssl | sync MDN, compressed | signed MDN with the right MIC, content stored | acknowledged, content identical | 2053 |
| ok | openssl | async MDN, compressed | signed MDN with the right MIC, content stored | acknowledged, content identical | 2421 |
| ok | go | sync MDN | signed MDN with the right MIC, content stored | acknowledged, content identical | 27 |
| ok | go | async MDN | signed MDN with the right MIC, content stored | acknowledged, content identical | 69 |
| ok | go | sync MDN, compressed | signed MDN with the right MIC, content stored | acknowledged, content identical | 37 |
| ok | go | async MDN, compressed | signed MDN with the right MIC, content stored | acknowledged, content identical | 56 |
| ok | phase2 | sync MDN | signed MDN with the right MIC, content stored | acknowledged, content identical | 651 |
| ok | phase2 | async MDN | signed MDN with the right MIC, content stored | acknowledged, content identical | 610 |
| ok | phase2 | sync MDN, compressed | signed MDN with the right MIC, content stored | acknowledged, content identical | 470 |
| ok | phase2 | async MDN, compressed | signed MDN with the right MIC, content stored | acknowledged, content identical | 604 |
| ok | mendelson | sync MDN | signed MDN with the right MIC, content stored | acknowledged, content identical | 3606 |
| ok | mendelson | async MDN | signed MDN with the right MIC, content stored | acknowledged, content identical | 1344 |
| ok | mendelson | sync MDN, compressed | signed MDN with the right MIC, content stored | acknowledged, content identical | 4459 |
| ok | mendelson | async MDN, compressed | signed MDN with the right MIC, content stored | acknowledged, content identical | 5957 |

## Gateway to partner

| | Partner | Case | Expected | Outcome | ms |
| --- | --- | --- | --- | --- | --- |
| ok | openssl | no MDN asked, compressed | content received | content identical | - |
| ok | go | sync MDN | signed MDN with the right MIC, content received | acknowledged, content identical | 1504 |
| ok | go | async MDN | signed MDN with the right MIC, content received | acknowledged, content identical | 2005 |
| ok | go | sync MDN, compressed | signed MDN with the right MIC, content received | acknowledged, content identical | 2001 |
| ok | go | async MDN, compressed | signed MDN with the right MIC, content received | acknowledged, content identical | 2001 |
| ok | phase2 | sync MDN | signed MDN with the right MIC, content received | acknowledged, content identical | 1502 |
| ok | phase2 | async MDN | signed MDN with the right MIC, content received | acknowledged, content identical | 2002 |
| ok | phase2 | sync MDN, compressed | signed MDN with the right MIC, content received | acknowledged, content identical | 2368 |
| ok | phase2 | async MDN, compressed | signed MDN with the right MIC, content received | acknowledged, content identical | 1501 |
| ok | mendelson | sync MDN | signed MDN with the right MIC, content received | acknowledged, content identical | 2507 |
| ok | mendelson | async MDN | signed MDN with the right MIC, content received | acknowledged, content identical | 6007 |
| ok | mendelson | sync MDN, compressed | signed MDN with the right MIC, content received | acknowledged, content identical | 2001 |
| ok | mendelson | async MDN, compressed | signed MDN with the right MIC, content received | acknowledged, content identical | 3004 |

## 50 MB file

| | Partner | Case | Expected | Outcome | ms |
| --- | --- | --- | --- | --- | --- |
| ok | openssl | partner to gateway | signed MDN with the right MIC, content stored | acknowledged, content identical | 4329 |
| ok | go | partner to gateway | signed MDN with the right MIC, content stored | acknowledged, content identical | 5209 |
| ok | go | gateway to partner | signed MDN with the right MIC, content received | acknowledged, content identical | 4090 |
| ok | phase2 | partner to gateway | signed MDN with the right MIC, content stored | acknowledged, content identical | 4326 |
| ok | phase2 | gateway to partner | signed MDN with the right MIC, content received | acknowledged, content identical | 11043 |
| ok | mendelson | partner to gateway | signed MDN with the right MIC, content stored | acknowledged, content identical | 8218 |
| ok | mendelson | gateway to partner | signed MDN with the right MIC, content received | acknowledged, content identical | 4521 |

## Messages received

| | Partner | Case | Expected | Outcome | ms |
| --- | --- | --- | --- | --- | --- |
| ok | openssl | signed and encrypted (control) | taken | taken, 1 stored (processed) | 2047 |
| ok | openssl | encrypted, not signed | refused, nothing stored | refused, 0 stored (processed/Error:signed-message-required) | 2041 |
| ok | openssl | signed, not encrypted | taken | taken, 1 stored (processed) | 2082 |
| ok | openssl | signed with another key | refused, nothing stored | refused, 0 stored (processed/Error:integrity-check-failed) | 2043 |
| ok | openssl | signed, then changed | refused, nothing stored | refused, 0 stored (processed/Error:integrity-check-failed) | 2041 |
| ok | openssl | encrypted data changed | refused, nothing stored | refused, 0 stored (processed/Error:integrity-check-failed) | 2078 |
| ok | openssl | encrypted to another certificate | refused, nothing stored | refused, 0 stored (processed/Error:decryption-failed) | 2042 |
| ok | openssl | the partner's certificate expired | refused, nothing stored | refused, 0 stored (processed/Error:integrity-check-failed) | 2062 |
| ok | openssl | the certificate the partner is leaving | taken | taken, 1 stored (processed) | 2071 |
| ok | openssl | the certificate the partner moved to | taken | taken, 1 stored (processed) | 2052 |
| ok | openssl | encrypted to the certificate we are leaving | taken | taken, 1 stored (processed) | 2056 |
| ok | openssl | compressed after signing | taken | taken, 1 stored (processed) | 2050 |
| ok | openssl | signed with SHA-1, encrypted with 3DES (an old station) | taken | taken, 1 stored (processed) | 2059 |
| ok | openssl | an unknown sender | refused, nothing stored | refused, 0 stored (HTTP 500) | 2076 |
| ok | openssl | a station that is not ours | refused, nothing stored | refused, 0 stored (HTTP 500) | 2020 |
| ok | openssl | the same Message-ID twice | both acknowledged and stored (rule 4: the intake removes duplicates) | 2 acknowledged, 2 stored | - |
| ok | openssl | a Message-ID made like a path | taken, no file named after it (rule 9) | 1 stored, 0 named after it | - |
| ok | openssl | an announced length over the limit | refused, and the gateway goes on (rule 10) | HTTP 413, next message taken | - |
| ok | openssl | a chunk over the limit | refused, and the gateway goes on (rule 10) | HTTP 413, next message taken | - |
| ok | openssl | a small message that expands to 300 MB | refused, and the gateway goes on (rule 10) | processed/Error:decompresion-failed, next message taken | - |
| ok | openssl | 60 MB of empty parts | refused, and the gateway goes on (rule 10) | processed/Error:decryption-failed, next message taken | - |
| ok | openssl | 60 MB of headers | refused, and the gateway goes on (rule 10) | processed/Error:decryption-failed, next message taken | - |
| ok | openssl | 60 MB of ASN.1 elements of one byte | refused, and the gateway goes on (rule 10) | processed/Error:decryption-failed, next message taken | - |

## Receipts

| | Partner | Case | Expected | Outcome | ms |
| --- | --- | --- | --- | --- | --- |
| ok | openssl | a correct MDN (control) | delivered | delivered (processed) | - |
| ok | openssl | a correct asynchronous MDN (control) | delivered | delivered (processed) | - |
| ok | openssl | the asynchronous MDN posted twice | delivered | delivered (processed) | - |
| ok | openssl | the partner has it already (processed/warning: duplicate-document) | delivered | delivered (processed/warning: duplicate-document) | - |
| ok | openssl | an MDN that is not signed | failed | failed (it is not signed) | - |
| ok | openssl | an asynchronous MDN that is not signed | failed | failed (Pending information file detected that is past max wait time, Failure most likely due to not receiving MDN response in Async mode) | - |
| ok | openssl | a signed MDN without a MIC | failed | failed (it has no MIC) | - |
| ok | openssl | a signed asynchronous MDN without a MIC | failed | failed (it has no MIC) | - |
| ok | openssl | a signed MDN that does not say what became of the message | failed | failed (it has no disposition) | - |
| ok | openssl | the same, asynchronous | failed | failed (it has no disposition) | - |
| ok | openssl | a signed MDN that names another message | failed | failed (it names another message) | - |
| ok | openssl | an asynchronous MDN that does not write our Message-ID as we do | failed | failed (Pending information file detected that is past max wait time, Failure most likely due to not receiving MDN response in Async mode) | - |
| ok | openssl | a web page instead of an asynchronous MDN | failed | failed (Pending information file detected that is past max wait time, Failure most likely due to not receiving MDN response in Async mode) | - |
| ok | openssl | a signed MDN with the MIC of another content | failed | failed (Message abandoned at attempt 2: MIC not matched. Forcing Resend) | - |
| ok | openssl | an asynchronous MDN with the MIC of another content | failed | failed (Message abandoned at attempt 2: MIC not matched. Forcing Resend) | - |
| ok | openssl | an MDN signed with another key | failed | failed (Signature Verification failed) | - |
| ok | openssl | an asynchronous MDN signed with another key | failed | failed (Pending information file detected that is past max wait time, Failure most likely due to not receiving MDN response in Async mode) | - |
| ok | openssl | an MDN signed with the partner's expired certificate | failed | failed (Signature Verification failed due to expired certificate.) | - |
| ok | openssl | a negative MDN (processed/error: decryption-failed) | failed | failed (processed/error: decryption-failed) | - |
| ok | openssl | the receipt is lost, and the partner refuses the same message again | failed | failed (processed/error: unexpected-processing-error) | - |
| ok | openssl | the partner takes the message and never answers | failed | failed (Message abandoned at attempt 2: Read timed out) | - |
| ok | openssl | the asynchronous MDN never comes | failed | failed (Pending information file detected that is past max wait time, Failure most likely due to not receiving MDN response in Async mode) | - |
| ok | openssl | HTTP 200 without an MDN | failed | failed (Missing start boundary) | - |
| ok | openssl | HTTP 500 | failed | failed (Message abandoned at attempt 2: Internal Server Error) | - |
| ok | openssl | HTTP 303, to another address | failed | failed (Message abandoned at attempt 2: See Other) | - |
| ok | openssl | nobody listens | failed | failed (Message abandoned at attempt 2: Connection refused (connect failed)) | - |
| ok | openssl | the other address | never asked | not asked | - |
| ok | openssl | a message sent again | the same Message-ID (rule 9) | 2 attempts, 1 Message-ID | - |

## What OpenAS2 does not say

| | Partner | Case | Expected | Outcome | ms |
| --- | --- | --- | --- | --- | --- |
| ok | openssl | a new configuration while files wait | each waiting file is sent all the same | taken while 28 waited, 60 of 60 sent | - |
| ok | openssl | a partner without an address | failed, with the reason (rule 3) | failed (it did not go through: Fatal error sending message:  org.openas2.params.InvalidParameterException: Missing value for required parameter: Attribute: as2_url - Key/Value pair: Attribute: as2_url/ at org.openas2.params.InvalidParameterException.checkValue(InvalidParameterException.java:52) at org.openas2.processor.sender.AS2SenderModule.checkRequired(AS2SenderModule.java:170) at org.openas2.processor.sender.AS2SenderModule.handle(AS2SenderModule.java:92) at org.openas2.processor.DefaultProcessor.handle(DefaultProcessor.java:55) at org.openas2.processor.receiver.MessageBuilderModule.processDocument(MessageBuilderModule.java:241) at org.openas2.processor.receiver.MessageBuilderModule.processDocument(MessageBuilderModule.java:122) at org.libredi.as2gateway.OutboxModule.processDocument(OutboxModule.java:57) at org.openas2.processor.receiver.DirectoryPollingModule.processFile(DirectoryPollingModule.java:378) at org.libredi.as2gateway.OutboxModule.processFile(OutboxModule.java:48) at org.openas2.processor.receiver.DirectoryPollingModule.processSingleFile(DirectoryPollingModule.java:274) at org.libredi.as2gateway.OutboxModule.processSingleFile(OutboxModule.java:81) at org.openas2.processor.receiver.DirectoryPollingModule$1.run(DirectoryPollingModule.java:297) at java.base/java.util.concurrent.ThreadPoolExecutor.runWorker(ThreadPoolExecutor.java:1144) at java.base/java.util.concurrent.ThreadPoolExecutor$Worker.run(ThreadPoolExecutor.java:642) at java.base/java.lang.Thread.run(Thread.java:1583)) | - |
| ok | openssl | an endpoint without a partner | failed, with the reason (rule 3) | failed (no partner of the configuration is sent the files of endpoint 999) | - |
| ok | openssl | a configuration without one of its certificates | refused, the one before stays in use | refused, a message is taken | - |
| ok | openssl | an asynchronous MDN asked for at the relay itself | only ever posted to the address of the endpoint (rule 8) | posted there | - |

## Many at once

| | Partner | Case | Expected | Outcome | ms |
| --- | --- | --- | --- | --- | --- |
| ok | openssl | 200 connections that announce 60 MB each and send nothing | a message among them is taken (rule 10) | taken | - |
| ok | openssl | ten files of 50 MB received at once | all acknowledged and stored, once | 10 acknowledged, 10 stored | - |
| ok | go, openssl | ten files of 50 MB sent at once | all delivered | 10 delivered | - |
| ok | openssl | headers of 1 MB, without an end | refused with HTTP 431 (rule 10) | HTTP 431 | - |
| ok | openssl | a body that comes a byte a second | refused with HTTP 408 (rule 10) | HTTP 408 | - |
| ok | openssl | a header line that ends with a CR only | refused with HTTP 400 (rule 10) | HTTP 400 | - |
| ok | openssl | a request that is no message | refused with HTTP 400 (rule 10) | HTTP 400 | - |
| ok | openssl | a body of 2 MB in chunks of one byte | taken, within 30 seconds | taken | 6434 |
| ok | openssl, go | after all of them | the gateway never stopped | 0 restarts | - |

## A replica that only receives

| | Partner | Case | Expected | Outcome | ms |
| --- | --- | --- | --- | --- | --- |
| ok | openssl | sync MDN | signed MDN with the right MIC, content stored | acknowledged, content identical | 2612 |
| ok | openssl | async MDN | signed MDN with the right MIC, content stored | acknowledged, content identical | 2538 |
| ok | openssl | a disk that is nearly full | HTTP 503: the partner sends again later | HTTP 503, 0 stored | - |

## Stopped in the middle

| | Partner | Case | Expected | Outcome | ms |
| --- | --- | --- | --- | --- | --- |
| ok | go | sending, SIGTERM | sent to the end, once | delivered, received 1 times | - |
| ok | go | receiving, SIGTERM | stored and acknowledged, or neither | stored 0, not acknowledged; up again: True | - |
| ok | go | sending, SIGKILL | said to be interrupted, for the connectors to send again | interrupted, received 0 times | - |
| ok | go | the same file handed over again | delivered, once | delivered, received 1 times | - |
| ok | go | receiving, SIGKILL | stored and acknowledged, or neither | stored 0, not acknowledged; up again: True | - |

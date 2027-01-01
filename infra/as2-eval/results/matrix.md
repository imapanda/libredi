# The AS2 interoperability matrix, as measured

Written by `matrix.py` on 2027-01-01; do not edit. The gateway of `infra/as2-gateway` (OpenAS2
4.15.0), partners: openssl, go. 60 of 60 cases ended as expected.

## Partner to gateway

| | Partner | Case | Expected | Outcome | ms |
| --- | --- | --- | --- | --- | --- |
| ok | openssl | sync MDN | signed MDN with the right MIC, content stored | acknowledged, content identical | 412 |
| ok | openssl | async MDN | signed MDN with the right MIC, content stored | acknowledged, content identical | 250 |
| ok | openssl | sync MDN, compressed | signed MDN with the right MIC, content stored | acknowledged, content identical | 78 |
| ok | openssl | async MDN, compressed | signed MDN with the right MIC, content stored | acknowledged, content identical | 252 |
| ok | go | sync MDN | signed MDN with the right MIC, content stored | acknowledged, content identical | 38 |
| ok | go | async MDN | signed MDN with the right MIC, content stored | acknowledged, content identical | 38 |
| ok | go | sync MDN, compressed | signed MDN with the right MIC, content stored | acknowledged, content identical | 63 |
| ok | go | async MDN, compressed | signed MDN with the right MIC, content stored | acknowledged, content identical | 60 |

## Gateway to partner

| | Partner | Case | Expected | Outcome | ms |
| --- | --- | --- | --- | --- | --- |
| ok | openssl | no MDN asked, compressed | content received | content identical |  |
| ok | go | sync MDN | signed MDN with the right MIC, content received | acknowledged, content identical | 2001 |
| ok | go | async MDN | signed MDN with the right MIC, content received | acknowledged, content identical | 2001 |
| ok | go | sync MDN, compressed | signed MDN with the right MIC, content received | acknowledged, content identical | 2003 |
| ok | go | async MDN, compressed | signed MDN with the right MIC, content received | acknowledged, content identical | 2004 |

## 50 MB file

| | Partner | Case | Expected | Outcome | ms |
| --- | --- | --- | --- | --- | --- |
| ok | openssl | partner to gateway | signed MDN with the right MIC, content stored | acknowledged, content identical | 1474 |
| ok | go | partner to gateway | signed MDN with the right MIC, content stored | acknowledged, content identical | 1762 |
| ok | go | gateway to partner | signed MDN with the right MIC, content received | acknowledged, content identical | 4031 |

## Messages received

| | Partner | Case | Expected | Outcome | ms |
| --- | --- | --- | --- | --- | --- |
| ok | openssl | signed and encrypted (control) | taken | taken, 1 stored (processed) | 68 |
| ok | openssl | encrypted, not signed | refused, nothing stored | refused, 0 stored (processed/Error:signed-message-required) | 41 |
| ok | openssl | signed, not encrypted | taken | taken, 1 stored (processed) | 83 |
| ok | openssl | signed with another key | refused, nothing stored | refused, 0 stored (processed/Error:integrity-check-failed) | 27 |
| ok | openssl | signed, then changed | refused, nothing stored | refused, 0 stored (processed/Error:integrity-check-failed) | 32 |
| ok | openssl | encrypted data changed | refused, nothing stored | refused, 0 stored (processed/Error:integrity-check-failed) | 41 |
| ok | openssl | encrypted to another certificate | refused, nothing stored | refused, 0 stored (processed/Error:decryption-failed) | 29 |
| ok | openssl | the partner's certificate expired | refused, nothing stored | refused, 0 stored (processed/Error:integrity-check-failed) | 64 |
| ok | openssl | the certificate the partner is leaving | taken | taken, 1 stored (processed) | 65 |
| ok | openssl | the certificate the partner moved to | taken | taken, 1 stored (processed) | 49 |
| ok | openssl | encrypted to the certificate we are leaving | taken | taken, 1 stored (processed) | 56 |
| ok | openssl | compressed after signing | taken | taken, 1 stored (processed) | 60 |
| ok | openssl | an unknown sender | refused, nothing stored | refused, 0 stored (HTTP 500) | 20 |
| ok | openssl | a station that is not ours | refused, nothing stored | refused, 0 stored (HTTP 500) | 17 |
| ok | openssl | the same Message-ID twice | both acknowledged and stored (rule 4: the intake removes duplicates) | 2 acknowledged, 2 stored |  |
| ok | openssl | a Message-ID made like a path | taken, no file named after it (rule 9) | 1 stored, 0 named after it |  |
| ok | openssl | an announced length over the limit | refused, and the gateway goes on (rule 10) | HTTP 413, next message taken |  |
| ok | openssl | a chunk over the limit | refused, and the gateway goes on (rule 10) | HTTP 413, next message taken |  |
| ok | openssl | a small message that expands to 300 MB | refused, and the gateway goes on (rule 10) | processed/Error:decompresion-failed, next message taken |  |

## Receipts

| | Partner | Case | Expected | Outcome | ms |
| --- | --- | --- | --- | --- | --- |
| ok | openssl | a correct MDN (control) | delivered | delivered (processed) |  |
| ok | openssl | a correct asynchronous MDN (control) | delivered | delivered (processed) |  |
| ok | openssl | the asynchronous MDN posted twice | delivered | delivered (processed) |  |
| ok | openssl | an MDN that is not signed | failed | failed (it is not signed) |  |
| ok | openssl | an asynchronous MDN that is not signed | failed | failed (it is not signed) |  |
| ok | openssl | a signed MDN without a MIC | failed | failed (it has no MIC) |  |
| ok | openssl | a signed asynchronous MDN without a MIC | failed | failed (it has no MIC) |  |
| ok | openssl | a signed MDN that names another message | failed | failed (it names another message) |  |
| ok | openssl | a signed MDN with the MIC of another content | failed | failed (processed) |  |
| ok | openssl | an asynchronous MDN with the MIC of another content | failed | failed (processed) |  |
| ok | openssl | an MDN signed with another key | failed | failed (msg_sent_mdn_processing_error) |  |
| ok | openssl | an asynchronous MDN signed with another key | failed | failed (mdn_asyn_receive_fail) |  |
| ok | openssl | an MDN signed with the partner's expired certificate | failed | failed (msg_send_exception) |  |
| ok | openssl | a negative MDN (processed/error: decryption-failed) | failed | failed (processed/error: decryption-failed) |  |
| ok | openssl | the partner takes the message and never answers | failed | failed (msg_send_exception) |  |
| ok | openssl | the asynchronous MDN never comes | failed | failed (mdn_asyn_receive_fail) |  |
| ok | openssl | HTTP 200 without an MDN | failed | failed (msg_sent_mdn_processing_error) |  |
| ok | openssl | HTTP 500 | failed | failed (msg_send_fail) |  |
| ok | openssl | nobody listens | failed | failed (msg_send_exception) |  |
| ok | openssl | a message sent again | the same Message-ID (rule 9) | 2 attempts, 1 Message-ID |  |

## Stopped in the middle

| | Partner | Case | Expected | Outcome | ms |
| --- | --- | --- | --- | --- | --- |
| ok | go | sending, SIGTERM | sent to the end, once | delivered, received 1 times |  |
| ok | go | receiving, SIGTERM | stored and acknowledged, or neither | stored 0, not acknowledged; up again: True |  |
| ok | go | sending, SIGKILL | said to be interrupted, for the connectors to send again | interrupted, received 0 times |  |
| ok | go | the same file handed over again | delivered, once | delivered, received 1 times |  |
| ok | go | receiving, SIGKILL | stored and acknowledged, or neither | stored 0, not acknowledged; up again: True |  |

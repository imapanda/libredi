# Getting help

Libredi is a young open-source project with no release yet, so help is best effort and public:
an answer given in a discussion helps the next person with the same question.

| You want to                                     | Go to                                                                                                                          |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Ask how to do something, or why it behaves so   | [Discussions, Q&A](https://github.com/imapanda/libredi/discussions/categories/q-a)                                             |
| Share an idea or a real-world EDI requirement   | [Discussions, Ideas](https://github.com/imapanda/libredi/discussions/categories/ideas)                                         |
| Ask about a partner's format or share a mapping | [Discussions, Partner formats & mappings](https://github.com/imapanda/libredi/discussions/categories/partner-formats-mappings) |
| Report a bug                                    | [A new issue](https://github.com/imapanda/libredi/issues/new/choose)                                                           |
| Report a security vulnerability                 | The [security policy](SECURITY.md), privately: never in a public issue or discussion                                           |
| Report a code of conduct problem                | The [code of conduct](CODE_OF_CONDUCT.md#reporting-an-issue), privately                                                        |
| Propose a change or a fix                       | [CONTRIBUTING.md](CONTRIBUTING.md)                                                                                             |

## Before you ask

- Search the existing [discussions](https://github.com/imapanda/libredi/discussions) and
  [issues](https://github.com/imapanda/libredi/issues): your question may already have an answer.
- **Never post real partner data or credentials.** Anonymize company names, addresses, GLNs,
  prices and references, and remove passwords, private keys, certificates and tokens, in every
  message, log and configuration you share. The repository is public.
- On an installation, run `scripts/diagnose.sh` first: it often names the problem and what to do
  ([what it checks](docs/operations.md#diagnose-an-installation)). It names your endpoints, partners
  and hosts: replace them before you paste it anywhere.
- Still stuck, make a bundle of the diagnosis, the logs and the configuration with
  `scripts/support-bundle.sh`. It removes secrets, partners' names and documents
  ([what, and how](docs/operations.md#a-support-bundle)), and you read it before you share it.
  Share it with the person who helps you rather than in public: it still describes your
  installation.
- Give the Libredi version (or commit), what you tried, and the exact error. An anonymized sample
  message and the mapping involved save everyone a round trip.

## What to expect

There is no support contract and no guaranteed response time. Maintainers answer when they can,
and other users are welcome to answer too. There is no commercial support at the moment.

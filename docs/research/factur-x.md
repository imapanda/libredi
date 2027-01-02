# Research: Factur-X

> Research snapshot of **2027-01-02**, for the epic
> [#170](https://github.com/imapanda/libredi/issues/170). Every source below was read that day.
> Facts marked *(unverified)* could not be read on a primary source. This is not legal advice.
>
> **Libredi writes no Factur-X today.** This page says what it would take and recommends how. The
> specification itself was **not read**: its publisher sends the download link to an email address.

## In short

- **Factur-X is a PDF a person reads, with the same invoice inside as XML**: a PDF/A-3 and a UN/CEFACT
  CII file attached to it. It is a French and German standard, the same as ZUGFeRD, and one of the
  three formats every company in the French reform must be able to receive ([FNFE][fnfe]).
- **The XML is the small part.** Libredi writes the CII already. What is new is a page that shows the
  whole invoice, in a PDF that meets PDF/A-3, and that says the same as the XML.
- **The CII version moved.** Factur-X 1.10, published on 8 December 2026, is based on CII **D25A-1**,
  in anticipation of a revised EN 16931; the version before was on D22B ([FNFE][fnfe]). Libredi writes
  D16B, which the EN 16931 artefacts check.
- **Recommendation: wait for a user who needs it, and for the specification to be read.** UBL and CII
  are formats of the reform too, and software to software they carry the same data. Factur-X serves
  a recipient who reads the PDF, which a company that sends EDIFACT today seldom has
  *(inference)*.

## What is in it

| Part | What it asks | Have we got it? |
| --- | --- | --- |
| The XML | CII in one of five profiles: MINIMUM, BASIC WL, BASIC, EN 16931, EXTENDED. The publisher's page says that only EN 16931 and EXTENDED "are permitted for retrofits in France and Germany" (read: for their reforms), and BASIC WL in France until 1 September 2027 ([FNFE][fnfe]) | The CII, in the plain EN 16931 profile, in D16B |
| The page | Everything a reader needs of the invoice | No. Nothing in Libredi writes a PDF |
| The container | PDF/A-3, the PDF made for archives that may hold other files: among others, its fonts are embedded and it is not encrypted ([PDFKit][pdfkit]). What Factur-X adds to it was not read | No |
| The metadata | An extension of the XMP metadata, of which the release gives an example ([FNFE][fnfe]), not read | No |

## Libraries

| Library | Licence | For Libredi |
| --- | --- | --- |
| [PDFKit][pdfkit] 0.22.0 (JavaScript) | MIT, active (last change on 1 January 2027) | Documents PDF/A-3b, attached files with a relationship, and its code has a method to add XMP metadata (`appendXML`). Fonts must be given: the standard ones are not embeddable. Six dependencies |
| [pdf-lib][pdflib] 1.17.1 (JavaScript) | MIT, last release in November 2021 | Not maintained. The two Factur-X packages of npm found, `@stafyniaksacha/facturx` and `node-zugferd`, rest on it |
| [Mustangproject][mustang] (Java) | Apache-2.0, active | The reference in Java. It would add a JVM to a stack of Node.js and Go |
| [factur-x][akretion] (Python) | BSD, active | Attaches an XML to a PDF that exists already |
| [veraPDF][verapdf] (Java) | GPL-3.0 or MPL-2.0, active | To check PDF/A-3 in the CI, in a container, as the JDK does for the XML today. Never shipped |

## Options

1. **Write the PDF ourselves, with PDFKit.** One more `syntax` of the e-invoice format. The page is
   drawn from the canonical invoice, like the XML, so the two cannot disagree. It costs a layout in
   two languages for any number of lines, a font to ship and its licence, and a check in the CI. A
   company will ask for its logo and its own layout next.
2. **Put our XML in a PDF the ERP already makes.** The customer keeps the layout they know. But the
   PDF has to arrive with the message and be matched to it, be PDF/A-3 or be converted, and nobody
   checks that it says the same as the XML. Libredi would then send two invoices that may differ.
3. **Leave it to the platform.** A platform must receive the three formats, and may offer to make the
   PDF *(unverified: ask it)*. Nothing to build.

**Option 3 today, and option 1 if a user needs Libredi to do it.** Option 2 breaks the rule the
project gives itself: an invoice that is not known to be right is not written.

## If we build it

1. Read the specification, its XMP schema and its code lists, and the licence of each.
2. Decide the CII version: whether the D16B that Libredi writes is valid in the D25A schemas and
   Schematron of Factur-X 1.10, which the release note calls backward compatible with the version
   before. If it is not, the CII writer needs a second version.
3. Draw the page: every field the XML has, tables over several pages, text from partners in any
   script the font has, and an error for a character it has not, rather than an empty square.
4. Bound the cost: an invoice of thousands of lines makes hundreds of pages. Write it as a stream, as
   the XML files are written one at a time.
5. Check in the CI: veraPDF on the container, the Factur-X Schematron and the EN 16931 artefacts on
   the XML taken back out of the PDF, and the amounts read from the text of the page.

## For the founder

- The download of the specification asks for an email address: who gives one, and do its terms let us
  keep a copy, quote it or ship its XMP schema?
- Does the first customer send invoices to companies that read a PDF? If not, this can wait.

## Sources

- FNFE-MPE: [Factur-X 1.10 and ZUGFeRD 2.6][fnfe], the presentation page, release of 8 December 2026
  (the download itself was not made).
- PDFKit: [getting started, PDF/A][pdfkit] and its
  [attachments](https://github.com/foliojs/pdfkit/blob/master/docs/attachments.md); versions and
  licences on the npm registry and GitHub.

[fnfe]: https://fnfe-mpe.org/factur-x/factur-x_en/
[pdfkit]: https://github.com/foliojs/pdfkit/blob/master/docs/getting_started.md
[pdflib]: https://github.com/Hopding/pdf-lib
[mustang]: https://github.com/ZUGFeRD/mustangproject
[akretion]: https://github.com/akretion/factur-x
[verapdf]: https://github.com/veraPDF/veraPDF-apps

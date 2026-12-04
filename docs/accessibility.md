# Accessibility of the console

The console (`services/web`) aims at WCAG 2.2 level AA, in English and in French. Part of it is
checked by a machine on every change; the rest needs a person, before a release and after a
change of layout, colours or interaction.

## Checked automatically

`services/web/src/a11y.test.tsx` runs [axe-core](https://github.com/dequelabs/axe-core)
(MPL-2.0) with the rules of WCAG 2.0, 2.1 and 2.2 at levels A and AA, and the best practices of
axe, on every page of the console, in each language. It is a test of the web service, so the CI
runs it with the others, and a violation fails the build.

| State | Pages |
| --- | --- |
| Signed out | sign-in |
| An administrator | dashboard, messages, partners, endpoints, flows, API tokens; the forms of partners, endpoints and flows; a token just created |
| A viewer | the same pages, without their forms; the detail of a message, with its file segment by segment; the mapping editor, empty, with a mapping and the preview of its fixture, and with a field whose expression does not parse |
| Data that cannot be loaded | each page but the dashboard, with its error |
| The API cannot be reached | the console as it keeps the session |

What axe checks there: names of controls, links and landmarks; roles and their states; the order
of headings; tables and their headers; labels of form fields; the language of the document;
duplicate ids. A new page is added to `PAGES` in the test.

## Checked by a person

axe runs in jsdom, which has no layout: it cannot measure contrast, and no tool says how a page
sounds. Before a release, and after a change of layout or colours:

- [ ] **Contrast, in both themes**: text 4.5:1 and large text 3:1 against its background, and 3:1
      for borders of fields, focus outlines and marks that carry meaning (the confidence of a
      field, an error), in the light theme, the dark theme and the theme of the system. The dark
      theme is the one most likely to fall short.
- [ ] **Keyboard only**: every action reachable with Tab, Shift+Tab, Enter, Space and the arrows;
      the focus always visible; no trap; after a page change the focus on its heading.
- [ ] **Screen reader**: NVDA with Firefox and VoiceOver with Safari, in English and in French:
      the title of each page, the announcements of the live regions (a token created, a status),
      the error of a form read with its field, and tables read with their headers.
- [ ] **Zoom and reflow**: 200 % zoom, and a width of 320 CSS pixels, without loss of content or
      horizontal scrolling but for tables of data.
- [ ] **Motion and preferences**: nothing moves on its own; the theme of the system is followed.

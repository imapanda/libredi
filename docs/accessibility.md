# Accessibility of the console

The console (`services/web`) aims at WCAG 2.2 level AA, in English and in French. Part of it is
checked by a machine on every change; the rest needs a person, before a release and after a
change of layout, colours or interaction.

## Checked automatically

`services/web/src/a11y.test.tsx` runs [axe-core](https://github.com/dequelabs/axe-core)
(MPL-2.0) with the rules of WCAG 2.0, 2.1 and 2.2 at levels A and AA, and the best practices of
axe, on most pages of the console, in each language (not yet *Validate a sample*, *Usage* and the
promotion page). It is a test of the web service, so the CI
runs it with the others, and a violation fails the build.

| State | Pages |
| --- | --- |
| Signed out | sign-in |
| An administrator | dashboard, messages, partners, endpoints, flows, API tokens; the forms of partners, endpoints and flows; a token just created |
| A viewer | the same pages, without their forms; the detail of a message with each of its four tabs selected (what happened, the file segment by segment, a document opened, an output shown); the mapping editor, empty, with a mapping and the preview of its fixture, and with a field whose expression does not parse |
| An operator | the list of messages with a message selected, and the bulk replay to confirm |
| Data that cannot be loaded | each page but the dashboard, with its error |
| The API cannot be reached | the console as it keeps the session |

What axe checks there: names of controls, links and landmarks; roles and their states; the order
of headings; tables and their headers; labels of form fields; the language of the document;
duplicate ids. A new page is added to `PAGES` in the test.

`E2E_CONSOLE=1 scripts/e2e-compose.sh` also runs axe in a real browser (Playwright, on the Compose
stack), with the contrast of colours measured on the real layout:

- `pages.e2e.ts`, on every page and its form, in both languages and both themes; it also checks that
  no page scrolls sideways at a width of 320 CSS pixels (reflow), and that none has an error;
- `console.e2e.ts` and `admin.e2e.ts`, on the states a person reaches: each tab of a message, a
  message that failed, the first-run guide, a promotion, a token just created, the forms filled.

Two more tests cover what axe cannot see in jsdom:

- `contrast.test.ts` reads the tokens of `styles.css` and `mappings.css` and computes WCAG
  ratios in the light theme, the dark theme and the theme of the system (the two dark blocks
  must be identical). Text, muted text, links and errors: 4.5:1 on the page and on a surface.
  Button text on the accent, and the syntax colours of the mapping editor: 4.5:1. Focus outline,
  field borders (`--color-field-border`, also used by tabs) and accent marks: 3:1. A failure names
  the pair of tokens and the ratio. It also checks the style sheets: fields and tabs use the
  field border token (`--color-border` stays for decoration), no colour literal outside the
  tokens, no `animation`, `transition` or smooth scroll without a `prefers-reduced-motion` guard,
  and `main` and the document forms scroll sideways while the navigation wraps (reflow).
- `keyboard.test.tsx` checks that the focus is on the `h1` after a navigation (three pages), that
  it stays at the top when the browser has just loaded the page (the skip link comes first), and,
  on the message list and on each tab of a message, that no `tabindex` is positive and no control
  is out of the tab order, but the roving tabs and the rows and headings that take the focus by
  script. Every control takes the focus.
- `focus.test.tsx` checks where the focus goes within a page (WCAG 2.4.3, #593): to the heading of a
  form or a panel that opens, back to the button that opened it, and to what an action says it did
  when its own button goes (saved, removed, replayed, acknowledged, the last page of a list).
  `focus.tsx` has what does it. An action that removes the button that has the focus always says
  where it goes next, with `useFocusNext`; a button whose action runs is a `BusyButton`, which
  ignores clicks and is not `disabled`, because a browser takes the focus from a disabled button.

## Checked by a person

No tool says how a page sounds, and jsdom has no layout. Before a release, and after a change of
layout, colours or interaction:

- [ ] **Contrast of what the tokens do not cover**: a new colour, a text over an image or a
      gradient, a state drawn by colour (check it in both themes, and that it is not the only sign).
- [ ] **Keyboard only**: the order of Tab is the order of reading; the focus outline is visible
      on every control, over its real background; no trap in a dialog or a menu. The tests above
      check that controls can be reached, not that the order makes sense.
- [ ] **Screen reader**: NVDA with Firefox and VoiceOver with Safari, in English and in French:
      the title of each page, the announcements of the live regions (a token created, a status),
      the error of a form read with its field, and tables read with their headers.
- [ ] **Zoom and reflow**: 200 % zoom, and a width of 320 CSS pixels, in a real browser: the tests
      check that the page itself does not scroll sideways, not that nothing is cut.
- [ ] **Motion and preferences**: the theme of the system is followed, and the system setting
      "reduce motion" is respected by anything new that moves.

/*
 * The characters of the bytes 0x80 to 0xFF in each encoding of one byte per character, sixteen on a
 * line; U+FFFF where a byte is no character. Below 0x80, they are all ASCII. The control characters
 * that the ISO encodings have from 0x80 to 0x9F are left out: no export holds one, and a file that
 * seems to is in another encoding. Checked in code-pages.test.ts against the decoders of Node.js.
 */

export const CODE_PAGES = {
  "windows-1250":
    "€\uffff‚\uffff„…†‡\uffff‰Š‹ŚŤŽŹ" +
    "\uffff‘’“”•–—\uffff™š›śťžź" +
    "\u00a0\u02c7\u02d8Ł¤Ą¦§\u00a8©Ş«¬\u00ad®Ż" +
    "°±\u02dbł\u00b4µ¶·\u00b8ąş»Ľ\u02ddľż" +
    "ŔÁÂĂÄĹĆÇČÉĘËĚÍÎĎ" +
    "ĐŃŇÓÔŐÖ×ŘŮÚŰÜÝŢß" +
    "ŕáâăäĺćçčéęëěíîď" +
    "đńňóôőö÷řůúűüýţ\u02d9",
  "windows-1251":
    "ЂЃ‚ѓ„…†‡€‰Љ‹ЊЌЋЏ" +
    "ђ‘’“”•–—\uffff™љ›њќћџ" +
    "\u00a0ЎўЈ¤Ґ¦§Ё©Є«¬\u00ad®Ї" +
    "°±Ііґµ¶·ё№є»јЅѕї" +
    "АБВГДЕЖЗИЙКЛМНОП" +
    "РСТУФХЦЧШЩЪЫЬЭЮЯ" +
    "абвгдежзийклмноп" +
    "рстуфхцчшщъыьэюя",
  "windows-1252":
    "€\uffff‚ƒ„…†‡\u02c6‰Š‹Œ\uffffŽ\uffff" +
    "\uffff‘’“”•–—\u02dc™š›œ\uffffžŸ" +
    "\u00a0¡¢£¤¥¦§\u00a8©ª«¬\u00ad®\u00af" +
    "°±²³\u00b4µ¶·\u00b8¹º»¼½¾¿" +
    "ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏ" +
    "ÐÑÒÓÔÕÖ×ØÙÚÛÜÝÞß" +
    "àáâãäåæçèéêëìíîï" +
    "ðñòóôõö÷øùúûüýþÿ",
  "windows-1253":
    "€\uffff‚ƒ„…†‡\uffff‰\uffff‹\uffff\uffff\uffff\uffff" +
    "\uffff‘’“”•–—\uffff™\uffff›\uffff\uffff\uffff\uffff" +
    "\u00a0\u0385Ά£¤¥¦§\u00a8©\uffff«¬\u00ad®―" +
    "°±²³\u0384µ¶·ΈΉΊ»Ό½ΎΏ" +
    "ΐΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟ" +
    "ΠΡ\uffffΣΤΥΦΧΨΩΪΫάέήί" +
    "ΰαβγδεζηθικλμνξο" +
    "πρςστυφχψωϊϋόύώ\uffff",
  "windows-1254":
    "€\uffff‚ƒ„…†‡\u02c6‰Š‹Œ\uffff\uffff\uffff" +
    "\uffff‘’“”•–—\u02dc™š›œ\uffff\uffffŸ" +
    "\u00a0¡¢£¤¥¦§\u00a8©ª«¬\u00ad®\u00af" +
    "°±²³\u00b4µ¶·\u00b8¹º»¼½¾¿" +
    "ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏ" +
    "ĞÑÒÓÔÕÖ×ØÙÚÛÜİŞß" +
    "àáâãäåæçèéêëìíîï" +
    "ğñòóôõö÷øùúûüışÿ",
  "windows-1257":
    "€\uffff‚\uffff„…†‡\uffff‰\uffff‹\uffff\u00a8\u02c7\u00b8" +
    "\uffff‘’“”•–—\uffff™\uffff›\uffff\u00af\u02db\uffff" +
    "\u00a0\uffff¢£¤\uffff¦§Ø©Ŗ«¬\u00ad®Æ" +
    "°±²³\u00b4µ¶·ø¹ŗ»¼½¾æ" +
    "ĄĮĀĆÄÅĘĒČÉŹĖĢĶĪĻ" +
    "ŠŃŅÓŌÕÖ×ŲŁŚŪÜŻŽß" +
    "ąįāćäåęēčéźėģķīļ" +
    "šńņóōõö÷ųłśūüżž\u02d9",
  "iso-8859-1":
    "\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff" +
    "\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff" +
    "\u00a0¡¢£¤¥¦§\u00a8©ª«¬\u00ad®\u00af" +
    "°±²³\u00b4µ¶·\u00b8¹º»¼½¾¿" +
    "ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏ" +
    "ÐÑÒÓÔÕÖ×ØÙÚÛÜÝÞß" +
    "àáâãäåæçèéêëìíîï" +
    "ðñòóôõö÷øùúûüýþÿ",
  "iso-8859-2":
    "\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff" +
    "\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff" +
    "\u00a0Ą\u02d8Ł¤ĽŚ§\u00a8ŠŞŤŹ\u00adŽŻ" +
    "°ą\u02dbł\u00b4ľś\u02c7\u00b8šşťź\u02ddžż" +
    "ŔÁÂĂÄĹĆÇČÉĘËĚÍÎĎ" +
    "ĐŃŇÓÔŐÖ×ŘŮÚŰÜÝŢß" +
    "ŕáâăäĺćçčéęëěíîď" +
    "đńňóôőö÷řůúűüýţ\u02d9",
  "iso-8859-7":
    "\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff" +
    "\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff" +
    "\u00a0‘’£€₯¦§\u00a8©\u037a«¬\u00ad\uffff―" +
    "°±²³\u0384\u0385Ά·ΈΉΊ»Ό½ΎΏ" +
    "ΐΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟ" +
    "ΠΡ\uffffΣΤΥΦΧΨΩΪΫάέήί" +
    "ΰαβγδεζηθικλμνξο" +
    "πρςστυφχψωϊϋόύώ\uffff",
  "iso-8859-9":
    "\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff" +
    "\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff" +
    "\u00a0¡¢£¤¥¦§\u00a8©ª«¬\u00ad®\u00af" +
    "°±²³\u00b4µ¶·\u00b8¹º»¼½¾¿" +
    "ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏ" +
    "ĞÑÒÓÔÕÖ×ØÙÚÛÜİŞß" +
    "àáâãäåæçèéêëìíîï" +
    "ğñòóôõö÷øùúûüışÿ",
  "iso-8859-15":
    "\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff" +
    "\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff\uffff" +
    "\u00a0¡¢£€¥Š§š©ª«¬\u00ad®\u00af" +
    "°±²³Žµ¶·ž¹º»ŒœŸ¿" +
    "ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏ" +
    "ÐÑÒÓÔÕÖ×ØÙÚÛÜÝÞß" +
    "àáâãäåæçèéêëìíîï" +
    "ðñòóôõö÷øùúûüýþÿ",
  cp437:
    "ÇüéâäàåçêëèïîìÄÅ" +
    "ÉæÆôöòûùÿÖÜ¢£¥₧ƒ" +
    "áíóúñÑªº¿⌐¬½¼¡«»" +
    "░▒▓│┤╡╢╖╕╣║╗╝╜╛┐" +
    "└┴┬├─┼╞╟╚╔╩╦╠═╬╧" +
    "╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀" +
    "αßΓπΣσµτΦΘΩδ∞φε∩" +
    "≡±≥≤⌠⌡÷≈°∙·√\u207f²■\u00a0",
  cp850:
    "ÇüéâäàåçêëèïîìÄÅ" +
    "ÉæÆôöòûùÿÖÜø£Ø×ƒ" +
    "áíóúñÑªº¿®¬½¼¡«»" +
    "░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐" +
    "└┴┬├─┼ãÃ╚╔╩╦╠═╬¤" +
    "ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀" +
    "ÓßÔÒõÕµþÞÚÛÙýÝ\u00af\u00b4" +
    "\u00ad±‗¾¶§÷\u00b8°\u00a8·¹³²■\u00a0",
  cp852:
    "ÇüéâäůćçłëŐőîŹÄĆ" +
    "ÉĹĺôöĽľŚśÖÜŤťŁ×č" +
    "áíóúĄąŽžĘę¬źČş«»" +
    "░▒▓│┤ÁÂĚŞ╣║╗╝Żż┐" +
    "└┴┬├─┼Ăă╚╔╩╦╠═╬¤" +
    "đĐĎËďŇÍÎě┘┌█▄ŢŮ▀" +
    "ÓßÔŃńňŠšŔÚŕŰýÝţ\u00b4" +
    "\u00ad\u02dd\u02db\u02c7\u02d8§÷\u00b8°\u00a8\u02d9űŘř■\u00a0",
  cp858:
    "ÇüéâäàåçêëèïîìÄÅ" +
    "ÉæÆôöòûùÿÖÜø£Ø×ƒ" +
    "áíóúñÑªº¿®¬½¼¡«»" +
    "░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐" +
    "└┴┬├─┼ãÃ╚╔╩╦╠═╬¤" +
    "ðÐÊËÈ€ÍÎÏ┘┌█▄¦Ì▀" +
    "ÓßÔÒõÕµþÞÚÛÙýÝ\u00af\u00b4" +
    "\u00ad±‗¾¶§÷\u00b8°\u00a8·¹³²■\u00a0",
} as const;

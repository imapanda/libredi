#!/bin/sh
# Writes the gateway's partnerships.xml for the test bench, as the connectors write it in a deployment
# (infra/as2-gateway/README.md): LIBREDI, our station, with each partner, both ways. One line per partner:
#   endpoint  alias  URL-of-the-partner  options...
# The endpoint is the number of its folders (inbox/<n>, outbox/<n>); the AS2 id is the alias in
# capitals. Options: z (compressed), async (asynchronous MDN), none (no MDN asked), timeout=MS (how
# long a synchronous MDN is waited for), cert=ALIAS (another certificate than its own), old=ALIAS (the
# certificate it is rotating out).
#   partnerships.sh list    prints the table, which matrix.py reads
set -eu
partners() {
  cat <<'LIST'
1   gosync       http://gosync:8080
2   goasync      http://goasync:8080                 async
3   gosyncz      http://gosyncz:8080                 z
4   goasyncz     http://goasyncz:8080                z async
5   goslow       http://tools:9000
6   openssl      http://tools:8080/as2               z none
11  phase2       http://phase2:8080
12  phase2a      http://phase2a:8080                 async
13  phase2z      http://phase2z:8080                 z
14  phase2az     http://phase2az:8080                z async
21  mendelson    http://mendelson:8080/as2/HttpReceiver
22  mendelsona   http://mendelsona:8080/as2/HttpReceiver   async
23  mendelsonz   http://mendelsonz:8080/as2/HttpReceiver   z
24  mendelsonaz  http://mendelsonaz:8080/as2/HttpReceiver  z async
31  expired      http://tools:8090/expired           timeout=5000
32  rotating     http://tools:8090/good              timeout=5000 cert=openssl old=rotated
33  down         http://tools:9/                     cert=openssl timeout=5000
41  r-good       http://tools:8090/good              cert=openssl timeout=5000
42  r-unsigned   http://tools:8090/unsigned          cert=openssl timeout=5000
43  r-no-mic     http://tools:8090/no-mic            cert=openssl timeout=5000
44  r-bad-mic    http://tools:8090/bad-mic           cert=openssl timeout=5000
45  r-other      http://tools:8090/other             cert=openssl timeout=5000
46  r-wrong-key  http://tools:8090/wrong-key         cert=openssl timeout=5000
47  r-refused    http://tools:8090/refused           cert=openssl timeout=5000
48  r-silent     http://tools:8090/silent            cert=openssl timeout=5000
49  r-empty      http://tools:8090/empty             cert=openssl timeout=5000
50  r-http-500   http://tools:8090/http-500          cert=openssl timeout=5000
51  r-no-disposition  http://tools:8090/no-disposition  cert=openssl timeout=5000
52  r-lost       http://tools:8090/lost              cert=openssl timeout=5000
53  r-duplicate  http://tools:8090/duplicate         cert=openssl timeout=5000
55  r-moved      http://tools:8090/moved             cert=openssl timeout=5000
54  nowhere      -                                   cert=openssl
61  a-good       http://tools:8090/async-good        cert=openssl async
62  a-twice      http://tools:8090/async-good-twice  cert=openssl async
63  a-unsigned   http://tools:8090/async-unsigned    cert=openssl async
64  a-no-mic     http://tools:8090/async-no-mic      cert=openssl async
65  a-wrong-key  http://tools:8090/async-wrong-key   cert=openssl async
66  a-bad-mic    http://tools:8090/async-bad-mic     cert=openssl async
67  a-silent     http://tools:8090/silent-async      cert=openssl async
68  a-no-disposition  http://tools:8090/async-no-disposition  cert=openssl async
69  a-misnamed   http://tools:8090/async-misnamed    cert=openssl async
70  a-page       http://tools:8090/async-page        cert=openssl async
LIST
}
[ "${1:-}" != list ] || { partners; exit; }
mdn='signed-receipt-protocol=required, pkcs7-signature; signed-receipt-micalg=required, sha-256'

echo '<partnerships>'
# We take messages encrypted to our current certificate or to the one we are rotating out.
echo '  <partner name="LIBREDI" as2_id="LIBREDI" x509_alias="libredi" x509_alias_fallback="libredi-old" email="libredi@example.test"/>'
partners | while read -r n alias url options; do
  id=$(echo "$alias" | tr a-z A-Z) cert=$alias old="" z="" receipt="" asked=$mdn timeout=300000
  for o in $options; do
    case $o in
      z) z=yes ;;
      async) receipt='http://as2-gateway:10081' ;;
      none) asked=none ;;
      timeout=*) timeout=${o#*=} ;;
      cert=*) cert=${o#*=} ;;
      old=*) old=" x509_alias_fallback=\"${o#*=}\"" ;;
    esac
  done
  cat <<XML
  <partner name="$id" as2_id="$id" x509_alias="$cert"$old email="$alias@example.test"/>
  <partnership name="$n-out">
    <sender name="LIBREDI" endpoint="$n"/>
    <receiver name="$id" endpoint="$n"/>
    <pollerConfig enabled="true"/>
    <attribute name="protocol" value="as2"/>
    <attribute name="content_transfer_encoding" value="binary"/>
    <attribute name="subject" value="File \$attributes.filename\$"/>
    <attribute name="encrypt" value="aes256"/>
    <attribute name="sign" value="SHA-256"/>
    <attribute name="sockettimeout" value="$timeout"/>
    <attribute name="as2_mdn_options" value="$asked"/>
XML
  [ "$url" = - ] || echo "    <attribute name=\"as2_url\" value=\"$url\"/>"
  [ "$asked" = none ] || echo '    <attribute name="as2_mdn_to" value="libredi@example.test"/>'
  [ -z "$z" ] || echo '    <attribute name="compression_type" value="ZLIB"/>'
  [ -z "$receipt" ] || echo "    <attribute name=\"as2_receipt_option\" value=\"$receipt\"/>"
  cat <<XML
  </partnership>
  <partnership name="$n-in">
    <sender name="$id"/>
    <receiver name="LIBREDI" endpoint="$n"/>
    <attribute name="protocol" value="as2"/>
    <attribute name="as2_mdn_options" value="$mdn"/>
    <attribute name="mdn_relay" value="http://tools:8095/$n"/>
  </partnership>
XML
done
echo '</partnerships>'

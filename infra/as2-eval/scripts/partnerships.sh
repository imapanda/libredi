#!/bin/sh
# Writes OpenAS2's partnerships.xml for the test bench: LIBREDI (OpenAS2) with each Go
# station and with the OpenSSL partner, both ways.
set -eu
cat <<'XML'
<partnerships>
    <partner name="LIBREDI" as2_id="LIBREDI" x509_alias="libredi" email="libredi@example.test"/>
XML
for s in gosync goasync gosyncz goasyncz goslow openssl; do
  id=$(echo "$s" | tr a-z A-Z)
  echo "    <partner name=\"$id\" as2_id=\"$id\" x509_alias=\"$s\" email=\"$s@example.test\"/>"
done
partnership() { # receiver url compress async mdn
  id=$1
  cat <<XML
    <partnership name="LIBREDI-to-$id">
        <sender name="LIBREDI"/>
        <receiver name="$id"/>
        <pollerConfig enabled="true"/>
        <attribute name="protocol" value="as2"/>
        <attribute name="content_transfer_encoding" value="binary"/>
        <attribute name="subject" value="File \$attributes.filename\$"/>
        <attribute name="as2_url" value="$2"/>
        <attribute name="encrypt" value="aes256"/>
        <attribute name="sign" value="SHA-256"/>
        <attribute name="resend_max_retries" value="3"/>
XML
  [ "$3" = z ] && echo '        <attribute name="compression_type" value="ZLIB"/>'
  if [ "$5" = mdn ]; then
    echo '        <attribute name="as2_mdn_to" value="libredi@example.test"/>'
    echo '        <attribute name="as2_mdn_options" value="signed-receipt-protocol=optional, pkcs7-signature; signed-receipt-micalg=optional, sha-256"/>'
  else
    echo '        <attribute name="as2_mdn_options" value="none"/>'
  fi
  [ "$4" = async ] && echo '        <attribute name="as2_receipt_option" value="http://oas2:10081"/>'
  cat <<XML
    </partnership>
    <partnership name="$id-to-LIBREDI">
        <sender name="$id"/>
        <receiver name="LIBREDI"/>
        <attribute name="protocol" value="as2"/>
        <attribute name="as2_mdn_options" value="signed-receipt-protocol=optional, pkcs7-signature; signed-receipt-micalg=optional, sha-256"/>
        <attribute name="encrypt" value="aes256"/>
        <attribute name="sign" value="SHA-256"/>
    </partnership>
XML
}
partnership GOSYNC http://gosync:8080 - sync mdn
partnership GOASYNC http://goasync:8080 - async mdn
partnership GOSYNCZ http://gosyncz:8080 z sync mdn
partnership GOASYNCZ http://goasyncz:8080 z async mdn
partnership GOSLOW http://tools:9000 - sync mdn
partnership OPENSSL http://tools:8080/as2 z sync none
echo '</partnerships>'

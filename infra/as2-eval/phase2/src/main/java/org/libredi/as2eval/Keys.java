package org.libredi.as2eval;

import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyFactory;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.security.spec.PKCS8EncodedKeySpec;
import java.util.Base64;
import java.util.List;

/** Builds the PKCS#12 keystore phase2 wants from the PEM files of the bench. */
final class Keys {
    static final String PASSWORD = "phase2-test";
    /** Keystore aliases: our own key and the pinned certificate of the partner. */
    static final String SELF = "self";
    static final String PARTNER = "partner";

    private Keys() {}

    static Path build(Path dir, Path certPem, Path keyPem, Path partnerPem) throws Exception {
        CertificateFactory cf = CertificateFactory.getInstance("X.509");
        List<? extends Certificate> chain = cf.generateCertificates(Files.newInputStream(certPem)).stream().toList();
        Certificate partner = cf.generateCertificate(Files.newInputStream(partnerPem));
        KeyStore ks = KeyStore.getInstance("PKCS12");
        ks.load(null, null);
        ks.setKeyEntry(SELF, privateKey(Files.readString(keyPem, StandardCharsets.US_ASCII)),
                PASSWORD.toCharArray(), chain.toArray(new Certificate[0]));
        ks.setCertificateEntry(PARTNER, partner);
        Path file = dir.resolve("station.p12");
        try (OutputStream out = Files.newOutputStream(file)) {
            ks.store(out, PASSWORD.toCharArray());
        }
        return file;
    }

    /** PEM PKCS#8 ("BEGIN PRIVATE KEY"), as `openssl req -nodes` writes it. */
    private static PrivateKey privateKey(String pem) throws Exception {
        String body = pem.replaceAll("-----[A-Z ]+-----", "").replaceAll("\\s", "");
        PKCS8EncodedKeySpec spec = new PKCS8EncodedKeySpec(Base64.getDecoder().decode(body));
        try {
            return KeyFactory.getInstance("RSA").generatePrivate(spec);
        } catch (java.security.spec.InvalidKeySpecException notRsa) {
            return KeyFactory.getInstance("EC").generatePrivate(spec);
        }
    }
}

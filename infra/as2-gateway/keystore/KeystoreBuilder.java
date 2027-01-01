import java.io.InputStream;
import java.io.OutputStream;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.KeyFactory;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.security.spec.PKCS8EncodedKeySpec;
import java.util.Base64;

/**
 * Makes the PKCS#12 keystore OpenAS2 reads from the PEM files of a folder: {@code <alias>.pem} is a
 * certificate, {@code <alias>.key} its private key (PKCS#8, RSA) when it is one of ours.
 *
 * <pre>AS2_KEYSTORE_PASSWORD=... java KeystoreBuilder FOLDER KEYSTORE</pre>
 */
public final class KeystoreBuilder {
    private KeystoreBuilder() {
    }

    public static void main(String[] args) throws Exception {
        Path folder = Path.of(args[0]);
        Path target = Path.of(args[1]);
        char[] password = System.getenv("AS2_KEYSTORE_PASSWORD").toCharArray();
        KeyStore store = KeyStore.getInstance("PKCS12");
        store.load(null, null);
        CertificateFactory x509 = CertificateFactory.getInstance("X.509");
        try (DirectoryStream<Path> files = Files.newDirectoryStream(folder, "*.pem")) {
            for (Path file : files) {
                String alias = file.getFileName().toString().replaceFirst("\\.pem$", "");
                Certificate certificate;
                try (InputStream in = Files.newInputStream(file)) {
                    certificate = x509.generateCertificate(in);
                }
                Path key = folder.resolve(alias + ".key");
                if (Files.exists(key)) {
                    store.setKeyEntry(alias, privateKey(Files.readString(key)), password, new Certificate[] {certificate});
                } else {
                    store.setCertificateEntry(alias, certificate);
                }
            }
        }
        Path temporary = target.resolveSibling(".keystore");
        try (OutputStream out = Files.newOutputStream(temporary)) {
            store.store(out, password);
        }
        Files.move(temporary, target, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        System.out.println("{\"level\":\"INFO\",\"message\":\"keystore written\",\"entries\":" + store.size() + "}");
    }

    private static PrivateKey privateKey(String pem) throws Exception {
        String body = pem.replaceAll("-----[A-Z ]+-----", "").replaceAll("\\s", "");
        return KeyFactory.getInstance("RSA").generatePrivate(new PKCS8EncodedKeySpec(Base64.getDecoder().decode(body)));
    }
}

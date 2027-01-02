import java.io.IOException;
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
import java.security.interfaces.RSAPrivateCrtKey;
import java.security.interfaces.RSAPublicKey;
import java.security.spec.PKCS8EncodedKeySpec;
import java.util.Base64;
import javax.xml.parsers.DocumentBuilderFactory;
import org.w3c.dom.Node;
import org.w3c.dom.NodeList;

/**
 * Checks a version of the configuration, and makes the PKCS#12 keystore OpenAS2 reads from its PEM files:
 * {@code <alias>.pem} is a certificate, {@code <alias>.key} its private key (PKCS#8, RSA) when it is one
 * of ours. OpenAS2 would take a version that names a certificate it does not have, and say so with the
 * first message only: here the version is refused, and the one before stays in use.
 *
 * <pre>AS2_KEYSTORE_PASSWORD=... java Configuration FOLDER KEYSTORE</pre>
 */
public final class Configuration {
    private Configuration() {
    }

    public static void main(String[] args) throws Exception {
        try {
            System.out.println("{\"level\":\"INFO\",\"message\":\"keystore written\",\"entries\":"
                    + write(Path.of(args[0]), Path.of(args[1])) + "}");
        } catch (Exception e) { // never what a key holds: its exceptions say what is wrong with its format
            System.out.println("{\"level\":\"ERROR\",\"message\":\"the configuration is refused: "
                    + String.valueOf(e.getMessage()).replaceAll("[\"\\\\\\p{Cntrl}]", " ") + "\"}");
            System.exit(1);
        }
    }

    private static void read(Path folder, KeyStore store, char[] password) throws Exception {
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
                    PrivateKey own = privateKey(Files.readString(key));
                    if (!(own instanceof RSAPrivateCrtKey rsa) || !(certificate.getPublicKey() instanceof RSAPublicKey of)
                            || !rsa.getModulus().equals(of.getModulus())) {
                        throw new IOException("the key of " + alias + " is not the one of its certificate");
                    }
                    store.setKeyEntry(alias, own, password, new Certificate[] {certificate});
                } else {
                    store.setCertificateEntry(alias, certificate);
                }
            }
        }
    }

    private static int write(Path version, Path target) throws Exception {
        char[] password = System.getenv("AS2_KEYSTORE_PASSWORD").toCharArray();
        KeyStore store = KeyStore.getInstance("PKCS12");
        store.load(null, null);
        Path folder = version.resolve("certificates");
        if (Files.isDirectory(folder)) { // none before the first partner: the gateway starts, and waits for it
            read(folder, store, password);
        }
        checkAliases(version.resolve("partnerships.xml"), store);
        Path temporary = target.resolveSibling(".keystore");
        try (OutputStream out = Files.newOutputStream(temporary)) {
            store.store(out, password);
        }
        Files.move(temporary, target, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        return store.size();
    }

    private static void checkAliases(Path partnerships, KeyStore store) throws Exception {
        DocumentBuilderFactory xml = DocumentBuilderFactory.newInstance();
        xml.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
        NodeList partners = xml.newDocumentBuilder().parse(partnerships.toFile()).getElementsByTagName("partner");
        for (int i = 0; i < partners.getLength(); i++) {
            for (String name : new String[] {"x509_alias", "x509_alias_fallback"}) {
                Node alias = partners.item(i).getAttributes().getNamedItem(name);
                if (alias != null && !store.containsAlias(alias.getNodeValue())) {
                    throw new IOException("a partner names the certificate " + alias.getNodeValue() + ", which is not there");
                }
            }
        }
    }

    private static PrivateKey privateKey(String pem) throws Exception {
        String body = pem.replaceAll("-----[A-Z ]+-----", "").replaceAll("\\s", "");
        return KeyFactory.getInstance("RSA").generatePrivate(new PKCS8EncodedKeySpec(Base64.getDecoder().decode(body)));
    }
}

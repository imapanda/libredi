// Configures and queries a mendelson AS2 station from the outside: JDBC to its HSQLDB
// (port 3336) only, nothing from mendelson is imported or linked (mendelson is GPL-2.0, this
// repository AGPL-3.0). Uses java.* and the JDBC driver that ships in mendelson's jlib/db.
//
//   Station wait                       until both databases exist (the server created them)
//   Station setup                      partners, certificates and keystore, from the environment
//   Station await FILE START_MS SECS   final state of the message sent from FILE, as a JSON line
//   Station received                   one JSON line per file received and stored in the inbox
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyFactory;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.security.spec.PKCS8EncodedKeySpec;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.Statement;
import java.util.Base64;
import java.util.HexFormat;
import java.util.Locale;

public class Station {
  // Fixed by mendelson: the DB user, and the values of its enumerations (see the report).
  static final String USER = "sa", PASSWORD = "as2dbadmin", KEYSTORE_PASSWORD = "test";
  static final int SIGN_SHA256 = 5, ENCRYPT_AES_256_CBC = 10, COMPRESSION_NONE = 1, COMPRESSION_ZLIB = 2;
  static final int CERT_ENCRYPT = 1, CERT_SIGN = 2, DIRECTION_OUT = 2, STATE_FINISHED = 1, STATE_STOPPED = 3;

  static Connection connect(String db) throws Exception {
    return DriverManager.getConnection("jdbc:hsqldb:hsql://localhost:3336/" + db, USER, PASSWORD);
  }

  static String env(String name, String fallback) {
    String v = System.getenv(name);
    return v == null || v.isEmpty() ? fallback : v;
  }

  public static void main(String[] args) throws Exception {
    Class.forName("org.hsqldb.jdbc.JDBCDriver");
    switch (args[0]) {
      case "wait" -> waitForDatabases();
      case "setup" -> setup();
      case "await" -> await(args[1], Long.parseLong(args[2]), Integer.parseInt(args[3]));
      case "received" -> received();
      default -> throw new IllegalArgumentException("unknown mode " + args[0]);
    }
  }

  static void waitForDatabases() throws Exception {
    long end = System.currentTimeMillis() + 180_000;
    while (true) {
      try (Connection c = connect("config"); Connection r = connect("runtime")) {
        if (count(c, "SELECT COUNT(*) FROM keydata WHERE purpose = 2") > 0
            && count(c, "SELECT COUNT(*) FROM partner") > 0
            && count(r, "SELECT COUNT(*) FROM messages") >= 0) {
          return;
        }
      } catch (Exception e) {
        if (System.currentTimeMillis() > end) throw e;
      }
      Thread.sleep(1000);
    }
  }

  static long count(Connection c, String sql) throws Exception {
    try (Statement s = c.createStatement(); ResultSet rs = s.executeQuery(sql)) {
      rs.next();
      return rs.getLong(1);
    }
  }

  static byte[] pem(Path file, String label) throws Exception {
    String text = Files.readString(file);
    int from = text.indexOf("-----BEGIN " + label + "-----");
    if (from < 0) throw new IllegalArgumentException(file + " holds no " + label);
    String body = text.substring(from + label.length() + 16, text.indexOf("-----END " + label + "-----", from));
    return Base64.getMimeDecoder().decode(body);
  }

  static X509Certificate certificate(Path file) throws Exception {
    try (InputStream in = Files.newInputStream(file)) {
      return (X509Certificate) CertificateFactory.getInstance("X.509").generateCertificate(in);
    }
  }

  // mendelson identifies a certificate by its SHA-1 fingerprint, upper case, colon separated.
  static String fingerprint(X509Certificate cert) throws Exception {
    byte[] d = MessageDigest.getInstance("SHA-1").digest(cert.getEncoded());
    return HexFormat.ofDelimiter(":").withUpperCase().formatHex(d);
  }

  static void setup() throws Exception {
    String self = env("SELF", "MENDELSON"), peer = env("PEER_ID", "LIBREDI");
    String peerUrl = env("PEER_URL", "http://as2-gateway:10080");
    String host = env("SELF_HOST", self.toLowerCase(Locale.ROOT));
    boolean async = "1".equals(env("ASYNC", "0")), compress = "1".equals(env("COMPRESS", "0"));
    Path certs = Path.of(env("CERTS", "/certs"));
    X509Certificate own = certificate(certs.resolve(self.toLowerCase(Locale.ROOT) + ".pem"));
    X509Certificate theirs = certificate(certs.resolve(peer.toLowerCase(Locale.ROOT) + ".pem"));
    PrivateKey key = KeyFactory.getInstance("RSA").generatePrivate(
        new PKCS8EncodedKeySpec(pem(certs.resolve(self.toLowerCase(Locale.ROOT) + ".key"), "PRIVATE KEY")));

    // The keystore that mendelson keeps in its database: our key pair and the partner's
    // certificate, PKCS#12, password "test". It replaces the demo keys.
    KeyStore ks = KeyStore.getInstance("PKCS12");
    ks.load(null, null);
    char[] pw = KEYSTORE_PASSWORD.toCharArray();
    ks.setKeyEntry(self.toLowerCase(Locale.ROOT), key, pw, new Certificate[] {own});
    ks.setCertificateEntry(peer.toLowerCase(Locale.ROOT), theirs);
    ByteArrayOutputStream p12 = new ByteArrayOutputStream();
    ks.store(p12, pw);

    try (Connection c = connect("config")) {
      c.setAutoCommit(false);
      try (PreparedStatement ps = c.prepareStatement(
          "UPDATE keydata SET storagedata = ?, storagetype = 2, lastchanged = ?, securityprovider = 'BC' WHERE purpose = 2")) {
        ps.setObject(1, p12.toByteArray());
        ps.setLong(2, System.currentTimeMillis());
        if (ps.executeUpdate() != 1) throw new IllegalStateException("no enc/sign keystore row");
      }
      try (Statement s = c.createStatement()) {
        for (String t : new String[] {"certificates", "partnerevent", "httpheader", "partnersystem"}) {
          s.executeUpdate("DELETE FROM " + t);
        }
        s.executeUpdate("DELETE FROM partner");
      }
      String localUrl = "http://" + host + ":8080/as2/HttpReceiver";
      int local = insertPartner(c, self, 1, localUrl, localUrl, false, false);
      int remote = insertPartner(c, peer, 0, peerUrl, peerUrl, !async, compress);
      for (int id : new int[] {local, remote}) {
        X509Certificate cert = id == local ? own : theirs;
        insertCertificate(c, id, fingerprint(cert), CERT_ENCRYPT);
        insertCertificate(c, id, fingerprint(cert), CERT_SIGN);
      }
      c.commit();
      c.setAutoCommit(true);
      try (Statement s = c.createStatement()) {
        s.execute("CHECKPOINT"); // write the data files now: the program is stopped right after
      }
    }
    System.out.println("configured " + self + " -> " + peer + " async=" + async + " compress=" + compress);
  }

  static int insertPartner(Connection c, String name, int local, String url, String mdnUrl,
      boolean syncMdn, boolean compress) throws Exception {
    String sql = "INSERT INTO partner(as2ident, partnername, islocal, sign, encrypt, email, url, mdnurl, msgsubject,"
        + " contenttype, syncmdn, pollignorelist, pollinterval, msgcompression, signedmdn, usehttpauth,"
        + " usehttpauthasyncmdn, keeporiginalfilenameonreceipt, notifysend, notifyreceive, notifysendreceive,"
        + " notifysendenabled, notifyreceiveenabled, notifysendreceiveenabled, contenttransferencoding)"
        + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '*.tmp,*.temp', 1, ?, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1)";
    try (PreparedStatement ps = c.prepareStatement(sql, new String[] {"ID"})) {
      ps.setString(1, name);
      ps.setString(2, name);
      ps.setInt(3, local);
      ps.setInt(4, SIGN_SHA256);
      ps.setInt(5, ENCRYPT_AES_256_CBC);
      ps.setString(6, name.toLowerCase(Locale.ROOT) + "@example.test");
      ps.setString(7, url);
      ps.setString(8, mdnUrl);
      ps.setString(9, "AS2 interop test");
      ps.setString(10, "application/EDIFACT");
      ps.setInt(11, syncMdn ? 1 : 0);
      ps.setInt(12, compress ? COMPRESSION_ZLIB : COMPRESSION_NONE);
      ps.executeUpdate();
    }
    int id;
    try (PreparedStatement ps = c.prepareStatement("SELECT id FROM partner WHERE as2ident = ?")) {
      ps.setString(1, name);
      try (ResultSet rs = ps.executeQuery()) {
        rs.next();
        id = rs.getInt(1);
      }
    }
    try (PreparedStatement ps = c.prepareStatement("INSERT INTO partnerevent(partnerid) VALUES (?)")) {
      ps.setInt(1, id);
      ps.executeUpdate();
    }
    return id;
  }

  static void insertCertificate(Connection c, int partner, String fingerprint, int category) throws Exception {
    try (PreparedStatement ps = c.prepareStatement(
        "INSERT INTO certificates(partnerid, fingerprintsha1, category) VALUES (?, ?, ?)")) {
      ps.setInt(1, partner);
      ps.setString(2, fingerprint);
      ps.setInt(3, category);
      ps.executeUpdate();
    }
  }

  static String json(String s) {
    StringBuilder b = new StringBuilder("\"");
    for (char ch : (s == null ? "" : s).toCharArray()) {
      if (ch == '"' || ch == '\\') b.append('\\').append(ch);
      else if (ch < 0x20) b.append(String.format("\\u%04x", (int) ch));
      else b.append(ch);
    }
    return b.append('"').toString();
  }

  // The outgoing message whose payload has this file name: wait for a final state, then
  // report what mendelson itself recorded (state, MDN disposition, MIC comparison, last error).
  static void await(String filename, long startMs, int seconds) throws Exception {
    long end = startMs + seconds * 1000L;
    String id = null, error = "";
    int state = 0;
    try (Connection c = connect("runtime")) {
      while (System.currentTimeMillis() < end) {
        try (PreparedStatement ps = c.prepareStatement(
            "SELECT m.messageid, m.state FROM messages m JOIN payload p ON p.messageid = m.messageid"
            + " WHERE m.direction = ? AND p.originalfilename LIKE ? ORDER BY m.initdateutc DESC")) {
          ps.setInt(1, DIRECTION_OUT);
          ps.setString(2, "%" + filename);
          try (ResultSet rs = ps.executeQuery()) {
            if (rs.next()) {
              id = rs.getString(1);
              state = rs.getInt(2);
            }
          }
        }
        if (state == STATE_FINISHED || state == STATE_STOPPED) break;
        Thread.sleep(250);
      }
      long ms = System.currentTimeMillis() - startMs;
      String disposition = "", mic = "unknown";
      boolean mdn = false;
      if (id != null) {
        try (PreparedStatement ps = c.prepareStatement("SELECT dispositionstate, state FROM mdn WHERE relatedmessageid = ?")) {
          ps.setString(1, id);
          try (ResultSet rs = ps.executeQuery()) {
            while (rs.next()) {
              mdn = true;
              disposition = rs.getString(1);
            }
          }
        }
        // mendelson logs the MIC comparison of the MDN; it does not fail the message on a mismatch.
        try (PreparedStatement ps = c.prepareStatement("SELECT loglevel, details FROM messagelog WHERE messageid = ? ORDER BY id")) {
          ps.setString(1, id);
          try (ResultSet rs = ps.executeQuery()) {
            while (rs.next()) {
              String d = String.valueOf(rs.getObject(2));
              if (d.contains("(MIC) matches")) mic = "match";
              else if (d.contains("(MIC) does not match")) mic = "mismatch";
              if (rs.getInt(1) >= 900) error = d;
            }
          }
        }
      }
      boolean ok = state == STATE_FINISHED && mdn && mic.equals("match");
      if (!ok && error.isEmpty()) {
        error = id == null ? "message not found in the outbox log before the timeout"
            : state == STATE_FINISHED ? (mdn ? "MIC not confirmed" : "finished without MDN")
            : state == STATE_STOPPED ? "stopped" : "no final state before the timeout";
      }
      System.out.println("{\"messageId\":" + json(id) + ",\"ok\":" + ok + ",\"disposition\":" + json(disposition)
          + ",\"mic\":" + json(mic) + ",\"ms\":" + ms + ",\"error\":" + json(ok ? "" : error) + "}");
    }
  }

  static void received() throws Exception {
    try (Connection c = connect("runtime");
        Statement s = c.createStatement();
        ResultSet rs = s.executeQuery("SELECT m.messageid, p.originalfilename, p.payloadfilename FROM messages m"
            + " JOIN payload p ON p.messageid = m.messageid WHERE m.direction = 1 AND m.state = 1"
            + " ORDER BY m.initdateutc, p.id")) {
      while (rs.next()) {
        Path file = Path.of(String.valueOf(rs.getString(3)));
        if (!Files.isRegularFile(file) || file.toString().contains("/pending/")) continue;
        MessageDigest sha = MessageDigest.getInstance("SHA-256");
        long size = 0;
        try (InputStream in = Files.newInputStream(file)) {
          byte[] buf = new byte[1 << 16];
          for (int n; (n = in.read(buf)) > 0; size += n) sha.update(buf, 0, n);
        }
        String name = rs.getString(2) == null ? file.getFileName().toString() : rs.getString(2);
        System.out.println("{\"event\":\"delivered\",\"messageId\":" + json(rs.getString(1)) + ",\"filename\":" + json(name)
            + ",\"sha256\":\"" + HexFormat.of().formatHex(sha.digest()) + "\",\"size\":" + size + "}");
      }
    }
  }
}

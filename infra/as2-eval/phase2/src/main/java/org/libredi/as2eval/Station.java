package org.libredi.as2eval;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.Executors;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

// AS2 test station on phase2, mirroring tools/as2-partner: receives on 8080 and 8081 (asynchronous
// MDNs), sends on request through the control endpoint on 8082.
public final class Station {
    /** Settings, all from the environment. */
    record Config(String self, String partner, String partnerUrl, String asyncMdnUrl,
            Path cert, Path key, Path partnerCert, Path out, int as2Port, int mdnPort, int controlPort) {
        static Config fromEnv() {
            return new Config(env("SELF", "PHASE2"), env("PARTNER", "LIBREDI"),
                    env("PARTNER_URL", "http://as2-gateway:10080"), env("ASYNC_MDN_URL", "http://phase2:8081/"),
                    Path.of(env("CERT", "/certs/phase2.pem")), Path.of(env("KEY", "/certs/phase2.key")),
                    Path.of(env("PARTNER_CERT", "/certs/libredi.pem")), Path.of(env("OUT", "/data/in")),
                    Integer.parseInt(env("AS2_PORT", "8080")), Integer.parseInt(env("MDN_PORT", "8081")),
                    Integer.parseInt(env("CONTROL_PORT", "8082")));
        }

        private static String env(String name, String fallback) {
            String v = System.getenv(name);
            return v == null || v.isBlank() ? fallback : v;
        }
    }

    private Station() {}

    public static void main(String[] args) throws Exception {
        Config config = Config.fromEnv();
        Path work = Files.createTempDirectory("phase2-station");
        Path keystore = Keys.build(work, config.cert(), config.key(), config.partnerCert());
        Outbox outbox = new Outbox(config, keystore, work);
        Inbox.start(config, keystore, work, outbox);

        HttpServer control = HttpServer.create(new InetSocketAddress(config.controlPort()), 0);
        control.setExecutor(Executors.newCachedThreadPool());
        control.createContext("/healthz", ex -> reply(ex, 200, "ok"));
        control.createContext("/send", ex -> {
            if (!"POST".equals(ex.getRequestMethod())) {
                reply(ex, 405, Json.obj("error", "POST only"));
                return;
            }
            Map<String, String> q = query(ex.getRequestURI().getRawQuery());
            Path file = q.containsKey("file") ? Path.of(q.get("file")) : null;
            if (file == null || !Files.isRegularFile(file)) {
                reply(ex, 400, Json.obj("ok", false, "error", "file missing or not found: " + q.get("file")));
                return;
            }
            reply(ex, 200, outbox.send(file, "1".equals(q.get("async")), "1".equals(q.get("compress"))));
        });
        control.start();
        Json.event("event", "started", "self", config.self(), "partner", config.partner());
    }

    private static Map<String, String> query(String raw) {
        Map<String, String> q = new HashMap<>();
        if (raw != null) {
            for (String pair : raw.split("&")) {
                String[] kv = pair.split("=", 2);
                q.put(URLDecoder.decode(kv[0], StandardCharsets.UTF_8),
                        kv.length > 1 ? URLDecoder.decode(kv[1], StandardCharsets.UTF_8) : "");
            }
        }
        return q;
    }

    private static void reply(HttpExchange ex, int status, String body) throws IOException {
        byte[] bytes = (body + "\n").getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json");
        ex.sendResponseHeaders(status, bytes.length);
        ex.getResponseBody().write(bytes);
        ex.close();
    }
}

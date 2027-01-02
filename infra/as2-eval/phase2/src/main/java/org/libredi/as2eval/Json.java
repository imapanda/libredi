package org.libredi.as2eval;

/** One-line JSON objects, without a library: keys and values alternate, null values are left out. */
final class Json {
    private Json() {}

    static String obj(Object... kv) {
        StringBuilder sb = new StringBuilder("{");
        for (int i = 0; i < kv.length; i += 2) {
            if (kv[i + 1] == null) {
                continue;
            }
            if (sb.length() > 1) {
                sb.append(',');
            }
            sb.append(str(kv[i].toString())).append(':');
            Object v = kv[i + 1];
            sb.append(v instanceof Number || v instanceof Boolean ? v.toString() : str(v.toString()));
        }
        return sb.append('}').toString();
    }

    private static String str(String s) {
        StringBuilder sb = new StringBuilder("\"");
        for (char c : s.toCharArray()) {
            switch (c) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> sb.append(c < 0x20 ? String.format("\\u%04x", (int) c) : String.valueOf(c));
            }
        }
        return sb.append('"').toString();
    }

    /** One event on stdout, flushed at once: tests read these lines to count deliveries. */
    static synchronized void event(Object... kv) {
        System.out.println(obj(kv));
        System.out.flush();
    }
}

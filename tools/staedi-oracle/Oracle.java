// Reads EDIFACT files with StAEDI (https://github.com/xlate/staedi, Apache-2.0), an independent
// Java implementation, and prints what it saw as one JSON line per file: the segments with their
// elements, the errors it reported, and the exception that stopped it, if any. Libredi's engine is
// then compared with it (packages/edifact/oracle/compare.ts). StAEDI is given no message schema
// (those would come from the UN directories, which the repository does not hold: ADR 7), so it
// checks the syntax and the envelopes: UNA, characters, UNB/UNH/UNT/UNZ counts and references.
//
//   java -cp staedi.jar Oracle.java <file or folder>...
import io.xlate.edi.stream.EDIInputFactory;
import io.xlate.edi.stream.EDIStreamEvent;
import io.xlate.edi.stream.EDIStreamReader;
import io.xlate.edi.stream.Location;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.stream.Stream;

public class Oracle {
  public static void main(String[] args) throws IOException {
    List<Path> files = new ArrayList<>();
    for (String arg : args) {
      Path path = Path.of(arg);
      if (Files.isDirectory(path)) {
        try (Stream<Path> walk = Files.walk(path)) {
          walk.filter(p -> p.toString().endsWith(".edi")).sorted().forEach(files::add);
        }
      } else {
        files.add(path);
      }
    }
    for (Path file : files) System.out.println(read(file));
  }

  /** One element: its repetitions, each a list of components. */
  static final class Element {
    final List<List<String>> repetitions = new ArrayList<>();
    boolean composite;
  }

  static String read(Path file) {
    StringBuilder segments = new StringBuilder();
    StringBuilder errors = new StringBuilder();
    String fatal = null;
    EDIInputFactory factory = EDIInputFactory.newFactory();
    factory.setProperty(EDIInputFactory.EDI_VALIDATE_CONTROL_STRUCTURE, true);
    factory.setProperty(EDIInputFactory.EDI_IGNORE_EXTRANEOUS_CHARACTERS, true);
    String tag = null;
    List<Element> elements = new ArrayList<>();
    int segmentCount = 0;
    String encoding;
    try {
      encoding = encodingOf(Files.readAllBytes(file));
    } catch (IOException e) {
      return "{\"file\":" + json(file.toString()) + ",\"segments\":[],\"errors\":[],\"fatal\":"
          + json(e.toString()) + "}";
    }
    try (InputStream in = Files.newInputStream(file);
        EDIStreamReader reader = factory.createEDIStreamReader(in, encoding)) {
      while (reader.hasNext()) {
        EDIStreamEvent event = reader.next();
        switch (event) {
          case START_SEGMENT -> {
            tag = reader.getText();
            elements = new ArrayList<>();
          }
          case END_SEGMENT -> {
            // UNA is the service string, not a segment (ISO 9735): the corpus does not count it.
            if ("UNA".equals(tag)) {
              tag = null;
              break;
            }
            if (segmentCount++ > 0) segments.append(',');
            segments.append(segment(tag, elements));
            tag = null;
          }
          case START_COMPOSITE -> element(elements, reader.getLocation()).composite = true;
          case ELEMENT_DATA -> {
            if (tag == null) break; // UNA and what is not inside a segment
            Location at = reader.getLocation();
            Element element = element(elements, at);
            int occurrence = Math.max(1, at.getElementOccurrence());
            while (element.repetitions.size() < occurrence) element.repetitions.add(new ArrayList<>());
            List<String> components = element.repetitions.get(occurrence - 1);
            int component = Math.max(1, at.getComponentPosition());
            while (components.size() < component - 1) components.add("");
            components.add(reader.getText());
          }
          case SEGMENT_ERROR, ELEMENT_DATA_ERROR, ELEMENT_OCCURRENCE_ERROR -> {
            Location at = reader.getLocation();
            if (errors.length() > 0) errors.append(',');
            errors.append("{\"kind\":").append(json(event.name()))
                .append(",\"code\":").append(json(reader.getErrorType().name()))
                .append(",\"segment\":").append(at.getSegmentPosition())
                .append(",\"tag\":").append(json(at.getSegmentTag()))
                .append(",\"element\":").append(at.getElementPosition())
                .append(",\"component\":").append(at.getComponentPosition())
                .append('}');
          }
          default -> {}
        }
      }
    } catch (Exception e) {
      fatal = e.getClass().getSimpleName() + ": " + e.getMessage();
    }
    return "{\"file\":" + json(file.toString())
        + ",\"segments\":[" + segments + "]"
        + ",\"errors\":[" + errors + "]"
        + ",\"fatal\":" + (fatal == null ? "null" : json(fatal)) + "}";
  }

  /**
   * The encoding of the bytes, from the character set the UNB names, as a receiver configures it:
   * UNOA and UNOB are subsets of ASCII, UNOC is ISO 8859-1 and UNOW is UTF-8. StAEDI reads ASCII
   * when it is not told, and would refuse every accented letter.
   */
  static String encodingOf(byte[] bytes) {
    String head = new String(bytes, 0, Math.min(bytes.length, 256), StandardCharsets.ISO_8859_1);
    int unb = head.indexOf("UNB");
    String set = unb < 0 || unb + 8 > head.length() ? "" : head.substring(unb + 4, unb + 8);
    return switch (set) {
      case "UNOC" -> "ISO-8859-1";
      case "UNOW" -> "UTF-8";
      default -> "US-ASCII";
    };
  }

  static Element element(List<Element> elements, Location at) {
    int position = Math.max(1, at.getElementPosition());
    while (elements.size() < position) elements.add(new Element());
    return elements.get(position - 1);
  }

  /** A segment as the corpus writes it: an element is its components; repeated, {repetitions}. */
  static String segment(String tag, List<Element> elements) {
    StringBuilder out = new StringBuilder("{\"tag\":").append(json(tag)).append(",\"elements\":[");
    for (int i = 0; i < elements.size(); i++) {
      if (i > 0) out.append(',');
      Element element = elements.get(i);
      if (element.repetitions.size() > 1) {
        out.append("{\"repetitions\":[");
        for (int r = 0; r < element.repetitions.size(); r++) {
          if (r > 0) out.append(',');
          out.append(components(element.repetitions.get(r)));
        }
        out.append("]}");
      } else {
        out.append(components(element.repetitions.isEmpty() ? List.of() : element.repetitions.get(0)));
      }
    }
    return out.append("]}").toString();
  }

  static String components(List<String> components) {
    StringBuilder out = new StringBuilder("[");
    for (int i = 0; i < components.size(); i++) {
      if (i > 0) out.append(',');
      out.append(json(components.get(i)));
    }
    return out.append(']').toString();
  }

  static String json(String text) {
    if (text == null) return "null";
    StringBuilder out = new StringBuilder("\"");
    for (char c : text.toCharArray()) {
      switch (c) {
        case '"' -> out.append("\\\"");
        case '\\' -> out.append("\\\\");
        case '\n' -> out.append("\\n");
        case '\r' -> out.append("\\r");
        case '\t' -> out.append("\\t");
        default -> {
          if (c < 0x20) out.append(String.format("\\u%04x", (int) c));
          else out.append(c);
        }
      }
    }
    return out.append('"').toString();
  }
}

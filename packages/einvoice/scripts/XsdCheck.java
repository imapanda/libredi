// Checks XML files against an XML Schema with the validator of the JDK (javax.xml.validation),
// for scripts/en16931-validate.sh: prints one line per file, "valid <file>" or
// "invalid <file>: <line>:<column> <message>", and exits 1 if one is invalid or if there is none:
// a check of nothing does not pass. External entities and
// DTDs are refused, and schemas are read from local files only.
//
//   java XsdCheck.java <schema.xsd> <file.xml>...
import java.io.File;
import javax.xml.XMLConstants;
import javax.xml.transform.stream.StreamSource;
import javax.xml.validation.Schema;
import javax.xml.validation.SchemaFactory;
import javax.xml.validation.Validator;
import org.xml.sax.SAXParseException;

public class XsdCheck {
  public static void main(String[] args) throws Exception {
    SchemaFactory factory = SchemaFactory.newInstance(XMLConstants.W3C_XML_SCHEMA_NS_URI);
    factory.setProperty(XMLConstants.ACCESS_EXTERNAL_DTD, "");
    factory.setProperty(XMLConstants.ACCESS_EXTERNAL_SCHEMA, "file");
    Schema schema = factory.newSchema(new File(args[0]));
    boolean failed = args.length < 2;
    if (failed) System.out.println("no file to check against " + args[0]);
    for (int i = 1; i < args.length; i++) {
      Validator validator = schema.newValidator();
      validator.setProperty(XMLConstants.ACCESS_EXTERNAL_DTD, "");
      validator.setProperty(XMLConstants.ACCESS_EXTERNAL_SCHEMA, "");
      try {
        validator.validate(new StreamSource(new File(args[i])));
        System.out.println("valid " + args[i]);
      } catch (SAXParseException e) {
        failed = true;
        System.out.println("invalid " + args[i] + ": " + e.getLineNumber() + ":" + e.getColumnNumber() + " " + e.getMessage());
      }
    }
    System.exit(failed ? 1 : 0);
  }
}

import type { FlowsMessages } from "./messages.ts";

export const flowsFr: FlowsMessages = {
  "flowForm.edit": "Modifier le flux «\u00A0{name}\u00A0»",
  "flowForm.change": "Modifier",
  "flowForm.fixed":
    "{partner}, {direction}, {message}. Rien de cela ne change\u00A0: créez un autre flux pour un autre message.",
  "flowForm.chain": "Mappings, dans l’ordre d’exécution",
  "flowForm.chainHint":
    "Un fichier d’un partenaire demande un mapping, d’EDIFACT vers le document canonique. Un fichier de l’ERP en demande deux\u00A0: de son fichier vers le document canonique, puis vers EDIFACT.",
  "flowForm.step": "Mapping {number}",
  "flowForm.addStep": "Ajouter un mapping",
  "flowForm.removeStep": "Retirer",
  "flowForm.removeStepLabel": "Retirer le mapping {number}",
  "flowForm.format": "Format de l’ERP (YAML ou JSON)",
  "flowForm.formatHint":
    "La structure du fichier de l’ERP\u00A0: CSV ou largeur fixe, et pour un fichier écrit vers l’ERP, JSON ou XML aussi. C’est le fichier de format du dossier d’un flux (contracts/erp-formats).",
  "flowForm.formatFile": "Le prendre dans un fichier",
  "flowForm.envelope": "Enveloppe des interchanges (UNB)",
  "flowForm.syntax": "Jeu de caractères",
  "flowForm.syntaxVersion": "Version de la syntaxe",
  "flowForm.sender": "Expéditeur\u00A0: votre identifiant",
  "flowForm.senderQualifier": "Qualifiant de l’expéditeur",
  "flowForm.recipient": "Destinataire\u00A0: l’identifiant du partenaire",
  "flowForm.recipientQualifier": "Qualifiant du destinataire",
  "flowForm.lineBreak": "Après chaque segment",
  "flowForm.lineBreak.none": "Rien",
  "flowForm.lineBreak.lf": "Un saut de ligne (LF)",
  "flowForm.lineBreak.crlf": "Un retour chariot et un saut de ligne (CRLF)",
  "flowForm.acknowledgements": "Point d’échange où vont les CONTRL",
  "flowForm.chooseEndpoint": "Choisir un point d’échange",
  "flowForm.needs": "Le worker ne peut pas encore exécuter ce flux\u00A0:",
  "flowForm.need.mapping": "il n’a pas de mapping",
  "flowForm.need.version": "la version de son message n’est pas un répertoire comme D.96A",
  "flowForm.need.format": "il n’a pas de format de l’ERP",
  "flowForm.need.formatRead":
    "il lit les fichiers de l’ERP, qui sont en CSV ou à largeur fixe seulement",
  "flowForm.need.source":
    "il n’a pas de point d’échange source\u00A0: un fichier de l’ERP trouve son flux par le point d’échange d’où il vient",
  "flowForm.need.destination": "il n’a pas de point d’échange de destination",
  "flowForm.need.destinationName":
    "le nom de son point d’échange de destination n’est pas de ceux que prennent les connecteurs\u00A0: lettres minuscules, chiffres, points, tirets et tirets bas",
  "flowForm.need.envelope":
    "il n’a pas d’enveloppe\u00A0: l’expéditeur et le destinataire de ses interchanges",
  "flowForm.need.acknowledgements": "il envoie des CONTRL, et n’a pas de point d’échange pour eux",
  "flowForm.need.acknowledgementName":
    "le nom du point d’échange de ses CONTRL n’est pas de ceux que prennent les connecteurs\u00A0: lettres minuscules, chiffres, points, tirets et tirets bas",
  "flowForm.need.parties": "les parties qu’il attend (settings.parties) ne sont pas valides",
  "flowForm.problem.formatYaml": "Le format de l’ERP n’est pas du YAML ou du JSON valide.",
  "flowForm.problem.formatKind":
    "Le format de l’ERP ne dit pas lequel il est\u00A0: format vaut csv, fixed-width, json ou xml.",
};

import type { EndpointsMessages } from "./messages.ts";

export const endpointsFr: EndpointsMessages = {
  "endpointForm.edit": "Modifier le point d’échange «\u00A0{name}\u00A0»",
  "endpointForm.fixed":
    "{kind}, {partner}. Ni l’un ni l’autre ne change\u00A0: créez un autre point d’échange pour un autre type ou un autre partenaire.",
  "endpointForm.enabled":
    "Activé (sinon, les fichiers qui arrivent par lui attendent là où ils sont, et entrent dès qu’il l’est à nouveau)",
  "endpointForm.settingsHint":
    "Les connecteurs transfèrent les fichiers avec leur propre configuration (connectors.json), qui désigne le point d’échange par son nom. Ce qui est enregistré ici sert au test de connexion et, pour la taille maximale d’un fichier, à l’API\u00A0: changez les deux.",
  "endpointForm.missing": "Pour tester la connexion, il manque encore\u00A0: {settings}.",
  "endpointForm.known.host": "Nom ou adresse du serveur",
  "endpointForm.known.port": "Port (vide pour le port habituel)",
  "endpointForm.known.user": "Nom d’utilisateur",
  "endpointForm.known.password": "Mot de passe",
  "endpointForm.known.privateKey": "Clé privée, avec ou à la place du mot de passe",
  "endpointForm.known.hostKeyFingerprint":
    "Empreinte de la clé d’hôte du serveur, comme SHA256:… (ED25519)",
  "endpointForm.known.knownHostsFile":
    "Ou le fichier «\u00A0known hosts\u00A0» des connecteurs, à la place de l’empreinte",
  "endpointForm.known.dir": "Dossier",
  "endpointForm.known.tls": "TLS",
  "endpointForm.known.caFile":
    "Fichier d’une autorité de certification privée, chez les connecteurs",
  "endpointForm.known.url": "Adresse (URL)",
  "endpointForm.known.secret": "Secret qui signe les requêtes",
  "endpointForm.known.mailbox": "Boîte (vide pour INBOX)",
  "endpointForm.known.maxFileBytes":
    "Taille maximale d’un fichier, en octets (vide pour la limite habituelle)",
  "endpointForm.choice.unset": "Non précisé ({value})",
  "endpointForm.choice.explicit": "Explicite",
  "endpointForm.choice.implicit": "Implicite",
  "endpointForm.choice.starttls": "STARTTLS",
  "endpointForm.choice.none": "Aucun\u00A0: en clair",
  "endpointForm.secret.where": "Où se trouve le secret",
  "endpointForm.secret.unset": "Non précisé",
  "endpointForm.secret.source.stored": "Scellé ici, avec le bouton Secrets",
  "endpointForm.secret.source.env": "Une variable des connecteurs",
  "endpointForm.secret.source.file": "Un fichier des connecteurs",
  "endpointForm.secret.name.stored": "Champ du secret scellé, comme password",
  "endpointForm.secret.name.env": "Nom de la variable",
  "endpointForm.secret.name.file": "Chemin du fichier",
  "endpointForm.secret.format.stored":
    "Une lettre minuscule, puis des lettres, des chiffres et des tirets, 32 caractères au plus.",
  "endpointForm.secret.format.env":
    "Des lettres, des chiffres, des points, des tirets et des tirets bas.",
  "endpointForm.secret.format.file": "Un chemin absolu, qui commence par une barre oblique.",
  "endpointForm.others": "Autres paramètres",
  "endpointForm.other.row": "Paramètre {number}",
  "endpointForm.other.name": "Paramètre",
  "endpointForm.other.type": "Type",
  "endpointForm.other.value": "Valeur",
  "endpointForm.other.add": "Ajouter un paramètre",
  "endpointForm.other.remove": "Retirer",
  "endpointForm.other.removeLabel": "Retirer le paramètre «\u00A0{name}\u00A0»",
  "endpointForm.type.text": "Texte",
  "endpointForm.type.number": "Nombre",
  "endpointForm.type.boolean": "Oui ou non",
  "endpointForm.type.secret": "Secret, par son nom",
  "endpointForm.type.json": "Liste ou objet (JSON)",
  "endpointForm.yes": "Oui",
  "endpointForm.no": "Non",
  "endpointForm.problem.secret":
    "Le paramètre «\u00A0{name}\u00A0» contient la valeur d’un secret\u00A0: retirez cette valeur et donnez plutôt le nom du secret.",
  "endpointForm.problem.address":
    "Le paramètre «\u00A0{name}\u00A0» est une adresse qui contient un mot de passe ou un utilisateur\u00A0: retirez-les, et donnez le nom du secret dans un paramètre à part.",
  "endpointForm.problem.secretName": "Donnez le nom du secret du paramètre «\u00A0{name}\u00A0».",
  "endpointForm.problem.number": "Le paramètre «\u00A0{name}\u00A0» attend un nombre.",
  "endpointForm.problem.json": "Le paramètre «\u00A0{name}\u00A0» n’est pas du JSON valide.",
  "endpointForm.problem.twice": "Le paramètre «\u00A0{name}\u00A0» est donné deux fois.",
  "endpointForm.problem.noName": "Un paramètre a une valeur, mais pas de nom.",
  "endpointForm.saved": "Le point d’échange «\u00A0{name}\u00A0» est enregistré.",
  "endpointForm.savedStoreSecret":
    "Le point d’échange «\u00A0{name}\u00A0» est enregistré. Ses paramètres nomment un secret qui n’est pas encore enregistré ({fields})\u00A0: enregistrez-le ci-dessous.",
};

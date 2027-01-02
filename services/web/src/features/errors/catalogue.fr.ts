import type { IssueCode } from "@libredi/edifact";
import type { Guide, MappingErrorCode } from "./catalogue.ts";

/*
 * The catalogue in French: a translation of the English of @libredi/edifact (validation) and of
 * catalogue.ts (mappings). Same rules as the other French texts of the console: a non-breaking
 * space before : ; ? ! and inside « », and wording that does not assume a gender.
 */

export const VALIDATION_GUIDE_FR: Record<IssueCode, Guide> = {
  INVALID_UNA: {
    title: "La chaîne de service UNA n’est pas valide",
    hint: "Écrire UNA suivi de six signes de ponctuation différents : séparateur de composants, séparateur d’éléments, marque décimale (. ou ,), caractère d’échappement, séparateur de répétitions (une espace avant la version 4 de la syntaxe) et terminateur de segment. La chaîne habituelle est UNA:+.? '.",
  },
  NO_INTERCHANGE: {
    title: "Le fichier ne contient aucun échange",
    hint: "Vérifier que le fichier a été écrit et reçu en entier : un fichier vide est souvent un fichier relevé avant la fin de son écriture.",
  },
  UNEXPECTED_END_OF_FILE: {
    title: "Le fichier se termine trop tôt",
    hint: "Le fichier a probablement été coupé. Vérifier qu’il a été reçu ou copié en entier, et que chaque segment se termine par son terminateur.",
  },
  INVALID_SEGMENT_TAG: {
    title: "Un segment ne commence pas par une étiquette valide",
    hint: "Un segment commence par une étiquette de trois caractères, comme BGM ou NAD, puis le séparateur d’éléments ou le terminateur. Chercher, avant cet endroit, un caractère en trop, une étiquette en minuscules ou un terminateur manquant.",
  },
  INVALID_CHARACTER: {
    title: "Un caractère n’est pas permis par le jeu de caractères",
    hint: "Réencoder le fichier dans le jeu de caractères que déclare UNB, ou en déclarer un plus large dans UNB : UNOC pour les accents d’Europe de l’Ouest, UNOW (UTF-8) pour tout caractère.",
  },
  UNSUPPORTED_CHARSET: {
    title: "Le jeu de caractères n’est pas pris en charge",
    hint: "Déclarer l’un des jeux UNOA à UNOL, ou UNOW, dans le premier composant du premier élément de UNB, et écrire le fichier dans ce jeu.",
  },
  WRONG_ENCODING: {
    title: "Le fichier est en UTF-8, et UNB dit autre chose",
    hint: "Demander à l’expéditeur de nommer UNOW, qui est l’UTF-8, ou d’écrire le fichier dans le jeu de caractères que nomme UNB, sans marque d’ordre des octets.",
  },
  SUSPECT_ENCODING: {
    title: "Le fichier est probablement en UTF-8, et UNB dit autre chose",
    hint: "Demander à l’expéditeur d’écrire le fichier dans le jeu de caractères que nomme UNB, ou de nommer UNOW, qui est l’UTF-8.",
  },
  CHARACTER_OUTSIDE_UNOA: {
    title: "UNB nomme UNOA, et les valeurs ont d’autres caractères",
    hint: "Rien n’est perdu : une minuscule ou un signe comme # se lit d’une seule façon. Demander à l’expéditeur de nommer UNOB, qui a les minuscules. Un flux strict peut en faire une erreur.",
  },
  UNNEEDED_RELEASE_CHARACTER: {
    title: "Un caractère d’échappement précède un caractère qui n’en a pas besoin",
    hint: "Si ce caractère fait partie du texte, l’expéditeur doit l’écrire deux fois. Sinon, il ne manque rien.",
  },
  MESSAGE_TOO_LARGE: {
    title: "Un message dépasse la mémoire permise",
    hint: "Augmenter memoryBudget si le message est vraiment aussi grand. Sinon, il manque probablement un UNT, ce qui fait du reste du fichier un seul message.",
  },
  TOO_MANY_ELEMENT_REPETITIONS: {
    title: "Un élément est répété trop de fois",
    hint: "Chercher un séparateur de répétitions employé comme texte ordinaire (le faire précéder du caractère d’échappement), ou un terminateur de segment manquant.",
  },
  SEGMENT_TOO_LONG: {
    title: "Un segment est trop long",
    hint: "Vérifier que le segment se termine par le terminateur que déclare la chaîne UNA, ou par une apostrophe sans elle : quand un terminateur manque, ce qui suit est lu comme le même segment.",
  },
  TOO_MANY_RECORDS: {
    title: "Le fichier contient trop de messages pour qu’il y soit répondu",
    hint: "Demander à l’expéditeur d’envoyer les messages dans plusieurs fichiers.",
  },
  TOO_MANY_ISSUES: {
    title: "Le fichier a trop de problèmes pour continuer",
    hint: "Corriger les premiers problèmes et contrôler le fichier à nouveau : quand il y en a autant, ils ont souvent une seule cause, comme un fichier qui n’est pas de l’EDIFACT ou qui est écrit avec un autre séparateur.",
  },
  UNSUPPORTED_SYNTAX_VERSION: {
    title: "La version de la syntaxe n’est pas prise en charge",
    hint: "Employer la version 3 ou 4 de la syntaxe (les versions 1 et 2 sont lues aussi), en deuxième composant du premier élément de UNB (par exemple UNOC:3).",
  },
  MISSING_ENVELOPE_SEGMENT: {
    title: "Un segment d’enveloppe manque",
    hint: "Chaque UNB est fermé par un UNZ, chaque UNG par un UNE et chaque UNH par un UNT. Ajouter le segment manquant, ou vérifier que le fichier n’a pas été coupé.",
  },
  EMPTY_INTERCHANGE: {
    title: "Un échange ne contient aucun message",
    hint: "N’envoyer un échange qu’avec les messages qu’il transporte.",
  },
  EMPTY_GROUP: {
    title: "Un groupe ne contient aucun message",
    hint: "N’envoyer un groupe qu’avec les messages qu’il transporte, ou ne pas utiliser de groupe.",
  },
  GROUPS_AND_MESSAGES_MIXED: {
    title: "Un échange a des messages dans des groupes et d’autres hors de tout groupe",
    hint: "Mettre tous les messages dans des groupes, ou aucun.",
  },
  UNEXPECTED_SEGMENT: {
    title: "Un segment se trouve là où aucun segment ne peut être",
    hint: "Les segments autres que ceux de l’enveloppe se placent entre un UNH et son UNT. Déplacer le segment dans son message, ou le retirer.",
  },
  UNT_COUNT_MISMATCH: {
    title: "UNT ne compte pas le bon nombre de segments",
    hint: "Compter les segments de UNH à UNT inclus et écrire ce nombre dans le premier élément de UNT. Un message modifié à la main doit être recompté.",
  },
  UNT_REFERENCE_MISMATCH: {
    title: "UNT ferme un autre message que celui ouvert par UNH",
    hint: "Écrire la référence du message de UNH (son premier élément) comme deuxième élément de UNT.",
  },
  UNE_COUNT_MISMATCH: {
    title: "UNE ne compte pas le bon nombre de messages",
    hint: "Écrire le nombre de messages entre UNG et UNE dans le premier élément de UNE.",
  },
  UNE_REFERENCE_MISMATCH: {
    title: "UNE ferme un autre groupe que celui ouvert par UNG",
    hint: "Écrire la référence du groupe de UNG (son cinquième élément) comme deuxième élément de UNE.",
  },
  UNZ_COUNT_MISMATCH: {
    title: "UNZ ne compte pas le bon nombre de messages ou de groupes",
    hint: "Écrire le nombre de messages (ou de groupes, si l’échange en contient) entre UNB et UNZ dans le premier élément de UNZ.",
  },
  UNZ_REFERENCE_MISMATCH: {
    title: "UNZ ferme un autre échange que celui ouvert par UNB",
    hint: "Écrire la référence de contrôle de l’échange de UNB (son cinquième élément) comme deuxième élément de UNZ.",
  },
  INVALID_DATE_TIME: {
    title: "La date ou l’heure de préparation n’en est pas une",
    hint: "Écrire la date sous la forme AAMMJJ avant la version 4 de la syntaxe et SSAAMMJJ dans celle-ci, et l’heure sous la forme HHMM.",
  },
  MISSING_MANDATORY_ELEMENT: {
    title: "Un élément ou un composant obligatoire est vide",
    hint: "Donner une valeur à l’élément, même sans rien de particulier à transmettre : un élément obligatoire ne peut pas être omis.",
  },
  INVALID_DATA_TYPE: {
    title: "Une valeur n’est pas du bon type",
    hint: "Comparer la valeur au type de l’élément : un élément numérique contient des chiffres, avec un signe moins devant et une marque décimale (celle de la chaîne UNA ; sans chaîne UNA, ou en version 4 de la syntaxe, un point ou une virgule), un élément alphabétique des lettres.",
  },
  MESSAGE_NOT_CHECKED: {
    title: "Un message n’a pas de définition et n’a donc pas été vérifié",
    hint: "Charger le registre de ce répertoire (celui tiré des fichiers de l’UN/ECE pour la version indiquée dans UNH), ou ignorer cet avertissement si le message n’a pas à être vérifié.",
  },
  MISSING_MANDATORY_SEGMENT: {
    title: "Un segment obligatoire manque",
    hint: "Ajouter le segment à la place que lui donne la structure du message. L’ordre des segments compte : un segment mal placé peut sembler manquer.",
  },
  TOO_MANY_REPETITIONS: {
    title: "Un segment ou un groupe revient trop souvent",
    hint: "Retirer les occurrences en trop, ou vérifier qu’il ne manque pas entre elles un segment qui ouvre un nouveau groupe.",
  },
  SEGMENT_OUT_OF_ORDER: {
    title: "Un segment n’est pas à sa place",
    hint: "Déplacer le segment à sa place dans la structure du message. Les segments d’un groupe suivent le segment qui ouvre le groupe.",
  },
  UNKNOWN_SEGMENT: {
    title: "Un segment ne fait pas partie du message",
    hint: "Retirer le segment, ou vérifier le type et la version du message dans UNH : ce segment appartient peut-être à un autre message.",
  },
  UNEXPECTED_ELEMENT: {
    title: "Un segment a plus d’éléments que sa définition",
    hint: "Retirer les éléments en trop, ou chercher dans une valeur un séparateur qui aurait dû être précédé du caractère d’échappement.",
  },
  UNEXPECTED_COMPONENT: {
    title: "Un élément a plus de composants que sa définition",
    hint: "Retirer les composants en trop, ou faire précéder du caractère d’échappement un séparateur de composants qui fait partie d’une valeur.",
  },
  REPETITION_NOT_ALLOWED: {
    title: "Un élément est répété en version 3 de la syntaxe",
    hint: "Employer la version 4 de la syntaxe dans UNB, ou ne déclarer aucun séparateur de répétitions dans la chaîne UNA (une espace juste avant le terminateur de segment) et envoyer les valeurs dans des segments distincts.",
  },
  ELEMENT_REPEATED_TOO_OFTEN: {
    title: "Un élément est répété plus souvent que permis",
    hint: "Retirer les répétitions en trop.",
  },
  AMBIGUOUS_NUMBER: {
    title: "Un nombre peut se lire de deux façons",
    hint: "Demander à l’émetteur de ne jamais séparer les milliers, et de déclarer dans sa chaîne UNA la marque qu’il écrit devant les décimales. Ainsi, 1,500 vaut un et demi, ou mille cinq cents pour un émetteur qui sépare les milliers : rien n’est deviné.",
  },
  VALUE_TOO_LONG: {
    title: "Une valeur est plus longue que son élément ne le permet",
    hint: "Raccourcir la valeur à la longueur de l’élément de données. Dans un message, un élément plus long peut parfois la recevoir ; une référence ou un identifiant de l’enveloppe doit être plus court.",
  },
  VALUE_TOO_SHORT: {
    title: "Une valeur est plus courte que son élément ne l’exige",
    hint: "Écrire la valeur en entier : les éléments de longueur fixe ne sont pas complétés automatiquement.",
  },
  UNKNOWN_CODE: {
    title: "Une valeur codée n’est pas dans sa liste de codes",
    hint: "Employer l’un des codes de la liste. Le guide de mise en œuvre du message chez le ou la partenaire indique ceux qui sont utilisés.",
  },
};

export const MAPPING_GUIDE_FR: Record<MappingErrorCode, Guide> = {
  INVALID_MAPPING: {
    title: "Le mapping n’a pas la structure attendue",
    hint: "Un champ a soit une expression, soit des champs à lui, jamais les deux ni aucun, et une table de correspondance ne contient que du texte. Ouvrir le mapping dans l’éditeur, corriger le champ indiqué, puis relancer les fixtures.",
  },
  INVALID_EXPRESSION: {
    title: "Une expression du mapping n’est pas du JSONata valide",
    hint: "Ouvrir le mapping dans l’éditeur : le champ y est signalé, avec la ligne et la colonne où l’expression cesse d’avoir un sens. La corriger, puis relancer les fixtures.",
  },
  UNAVAILABLE_FUNCTION: {
    title: "Une expression appelle une fonction interdite dans un mapping",
    hint: "Un mapping ne peut pas appeler de fonction qui lit l’horloge, tire un nombre au hasard ou évalue du texte comme du code, comme $now(), $random() ou $eval() : un même message doit toujours donner le même résultat. Prendre la valeur dans le message, ou dans une table de correspondance.",
  },
  EXPRESSION_FAILED: {
    title: "Une expression a échoué sur ce message",
    hint: "L’expression est valide, mais ce message lui donne une valeur qu’elle ne sait pas traiter : un texte au lieu d’un nombre, un segment absent, ou un $error() du mapping lui-même. Ajouter ce message aux fixtures du mapping et ajuster le champ pour qu’il le traite.",
  },
  TOO_DEEP: {
    title: "Une expression s’est appelée elle-même trop profondément",
    hint: "Une fonction du mapping s’appelle elle-même trop de fois. Chercher une récursion qui ne s’arrête pas, ou l’écrire comme une boucle sur les valeurs.",
  },
  TOO_LONG: {
    title: "Une expression a produit une suite trop longue",
    hint: "Un intervalle ou une boucle du mapping produit plus de valeurs que la limite. Vérifier les bornes des intervalles comme [1..n] avec ce message.",
  },
  TIMEOUT: {
    title: "Le mapping a pris trop de temps sur ce message",
    hint: "Le message est peut-être très grand, ou une expression parcourt les mêmes valeurs de nombreuses fois. Essayer le mapping sur ce message dans l’éditeur pour trouver le champ lent.",
  },
  OUT_OF_MEMORY: {
    title: "Le mapping a demandé plus de mémoire que permis",
    hint: "Le message est peut-être très grand, ou une expression le copie de nombreuses fois. Découper le fichier en messages s’il en contient beaucoup, ou simplifier l’expression qui construit de grandes valeurs.",
  },
  WORKER_FAILED: {
    title: "Le traducteur s’est arrêté pendant le mapping",
    hint: "Ce n’est pas un problème du message. Le rejouer ; s’il échoue encore, les journaux du traducteur en donnent la raison.",
  },
  CANONICAL_INVALID: {
    title: "Le document construit à partir de ce fichier n’est pas valide",
    hint: "Le document canonique entre les deux côtés du flux n’a pas une valeur attendue, ou en a une que son schéma refuse : le message nomme l’endroit et la règle, et rien n’a été envoyé. Si la valeur manque dans le fichier, ou si ses montants ne tombent pas juste, demander à son émetteur un fichier corrigé, sous une nouvelle référence : le même, renvoyé, est un doublon. Si le fichier est juste, ajouter le fichier aux fixtures du mapping, corriger le champ, puis rejouer le message avec la nouvelle version.",
  },
};

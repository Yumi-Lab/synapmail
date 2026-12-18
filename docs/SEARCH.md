# Comment fonctionne la recherche

Ce que le champ de recherche cherche, comment il découpe une requête, où il regarde, et ce qu'il ne
peut pas faire. Le contrat vit dans `lib/search.ts`, l'index local dans `lib/searchIndex.ts` /
`lib/searchIndexer.ts` / `lib/searchIndexFields.ts` — les valeurs citées ici en sont extraites, elles
ne sont jamais recopiées ailleurs dans le code.

## Les champs cherchés

Un terme est cherché dans **l'expéditeur, les destinataires, la copie et l'objet**
(`SEARCH_FIELDS = ['from', 'to', 'cc', 'subject']`), côté serveur, par un `SEARCH` IMAP — ou, pour
une boîte dont l'[index local](#lindex-local-des-en-têtes) est activé, dans la base, avec en plus les
**noms des pièces jointes** (`SEARCH_INDEX_FIELDS`, que la réponse déclare dans `fields`).

**Le corps des messages n'est PAS cherché.** Ce n'est pas un choix d'ergonomie, c'est une mesure : sur
IONOS, les critères `BODY` et `TEXT` sont REFUSÉS par le serveur, qui répond
`NO full text search not supported` (mesuré le 20/09/2026, contre une recherche sur l'objet qui
répond normalement dans le même run). La bannière le dit à la personne quand une recherche ne donne
aucun résultat.

Avant de rétablir la recherche dans le corps sur un autre serveur, il faut la MESURER sur ce serveur :
`scripts/check-search-capability.mjs` lit ce que le serveur annonce, et
`scripts/probe-search-body.mjs` lui pose directement la question. Ce que coûterait un index local du
CORPS, et le choix de fond qu'il engage, sont chiffrés dans [RECHERCHE-CORPS.md](RECHERCHE-CORPS.md) ;
la décision prise le 16/12/2026 est d'indexer **tout sauf le corps** — c'est l'index décrit plus bas.

## Comment une requête est découpée

`parseQuery(q)` (fonction pure, auto-contrôlée par `scripts/check-search-parse.mjs`) :

- **plusieurs mots = ET** — chaque mot doit se trouver dans au moins un des champs ci-dessus, dans
  n'importe quel ordre : « 3d cpi » et « cpi 3d » donnent le même ensemble ;
- **les guillemets** gardent une sous-chaîne exacte : `"3d cpi"` ne trouve que cette suite-là ;
- la casse et les espaces multiples sont ignorés, les doublons sont fondus ;
- un mot de **moins de 2 caractères** est ignoré (il ramènerait la boîte entière).

## Où l'on cherche : la portée

Trois portées, écrites dans l'URL (`SEARCH_SCOPES` : `scope=folder` par défaut, `scope=all`,
`scope=accounts`) :

- **ce dossier** — un `SELECT` + un `SEARCH` sur le dossier ouvert ;
- **tous les dossiers** — les dossiers de la boîte courante sont parcourus **dans l'ordre de leur
  utilité** (boîte de réception, envoyés, puis les autres par date du dernier message connu du
  cache), et les résultats sont **diffusés au fil de l'eau** (NDJSON) : les premières lignes
  s'affichent pendant que la recherche continue. La bannière avance (« 5 dossiers sur 23 ») et un
  bouton **Arrêter** interrompt le flux ; la liste déjà reçue reste à l'écran ;
- **toutes les boîtes** — le même flux, étendu à **toutes les boîtes accessibles** : les siennes,
  plus celles reçues en partage actif et non expiré. Quelles boîtes exactement, c'est la règle
  d'accès du produit qui le dit, et elle n'est écrite qu'à UN endroit
  (`ACTIVE_SHARE_SQL` / `listAccessibleAccounts` dans `lib/accountAccess.ts`, gardés par
  `scripts/check-share-rule.mjs`) : une boîte qu'on ne peut pas ouvrir ne peut pas être cherchée.
  La boîte active passe en premier, puis `ACCOUNT_CONCURRENCY` boîtes au plus sont ouvertes de
  front, chacune en deux passes (réception + envoyés d'abord). Une boîte injoignable n'arrête pas
  les autres : elle est signalée en fin de flux.

Changer de requête, ou quitter la page, annule proprement le flux en cours (`AbortController` côté
navigateur, fermeture des connexions IMAP côté serveur).

## L'identité d'un résultat

Un `uid` n'est unique que DANS un dossier d'une boîte : deux messages sans rapport peuvent porter
l'uid 3231 dans « Réception » et dans « Objets envoyés ». Dès que la portée sort du dossier affiché
(`isWideScope`), la liste mêle des origines — un résultat ne se désigne donc jamais par son uid seul.

Tout le parcours (ouvrir, cocher, agir, glisser, transférer) transporte le **triplet**
`{ accountId, folder, uid }` (`MessageOrigin` dans `lib/mailOrigin.ts`, source unique), et les
requêtes se construisent à partir de lui. C'est ce qui fait qu'un résultat trouvé dans « Objets
envoyés » s'OUVRE dans « Objets envoyés », et qu'une suppression porte sur le message affiché et non
sur son homonyme du dossier courant.

## Les plafonds, et pourquoi ils sont là

- **200 résultats affichés** (`SEARCH_RESULT_LIMIT`), les plus récents d'abord. La bannière ne le cache
  pas : « 2 406 résultats · 200 affichés ». `total` compte **toutes** les correspondances, pas
  seulement celles qui tiennent à l'écran.
- **Un index local des EN-TÊTES, par boîte et sur demande — jamais du corps.** Sans index, chaque
  recherche est un `SEARCH` IMAP sans index côté serveur, linéaire en taille de dossier (mesuré en
  production le 16/12/2026 : p90 7,4 s, 23 s sur un dossier de 160 000 messages, 33 s pour « tous les
  dossiers » d'une boîte de 146 000). L'index ramène ces recherches à la base ; ce qu'il garde, ce
  qu'il ne garde jamais et ce qu'il ne sait pas faire sont dans la section suivante. Chercher dans le
  CORPS resterait un autre choix (volume, confidentialité : [RECHERCHE-CORPS.md](RECHERCHE-CORPS.md)),
  qui n'est pas pris.

## L'index local des en-têtes

Désactivé par défaut pour toute boîte. Le propriétaire l'active dans **Réglages → Comptes**, ligne
« Index de recherche » de la boîte (routes `GET`/`PUT /api/accounts/[id]/search-index`, session
seule, propriétaire seul — jamais un délégué, jamais une clé API ; cf. `docs/API.md`). La ligne
affiche l'avancement (« 12 400 / 146 000 messages indexés, 3 dossiers en cours »), la date de la
dernière synchronisation et, le cas échéant, l'erreur du dernier passage. **Désactiver EFFACE l'index
de la boîte** (lignes et curseurs de dossiers, dans une transaction) : ce qui n'est plus voulu n'est
plus stocké.

**Ce qui est indexé, par message** (`search_index`, clé `(account_id, folder, uid)`, effacée avec la
boîte) : dossier, UID, UIDVALIDITY du dossier, `Message-ID`, `In-Reply-To`, date, expéditeur (nom et
adresse), destinataires, copies, objet, drapeaux lu / étoile, taille, présence et **noms des pièces
jointes** (lus dans la STRUCTURE du message, jamais en téléchargeant une partie). `References` n'est
pas dans l'enveloppe IMAP : il n'est pas stocké.

**D'où viennent les adresses** : l'ENVELOPE est l'analyse que fait le SERVEUR des en-têtes, et un en-tête
qu'il ne sait pas analyser revient comme une liste VIDE — mesuré sur le staging avec `To: a@b.c⏎ <a@b.c>`
(l'adresse, puis `<adresse>` sur une ligne repliée) : 845 lignes sans destinataire, 914 messages que
`SEARCH TO` trouvait et que l'index ratait. L'index doit être un SUR-ensemble de la recherche du
serveur : l'indexeur demande donc aussi les en-têtes bruts `From`, `To`, `Cc` (section
`BODY.PEEK[HEADER.FIELDS (From To Cc)]` — ces trois champs seulement) et, pour chaque champ, prend
l'ENVELOPE quand elle porte au moins une adresse, sinon ce que `mailparser` lit dans l'en-tête brut (mots
RFC 2047 décodés) ; un en-tête brut sans aucune adresse analysable est gardé comme son texte décodé, pour
que le terme reste trouvable. L'analyse de `mailparser` peut elle aussi être PARTIELLE sur un en-tête que
le serveur a refusé — mesuré sur le staging avec des formulaires web mal écrits, `From: Nom
<a@gmail.com<0612345678<<>` : le nom est gardé, l'adresse devient `0612345678<<` et `a@gmail.com`
disparaît ; 33 messages que le serveur trouvait pour « gmail » et que l'index ratait. Pour tout champ
dont l'ENVELOPE est vide, le texte décodé de l'en-tête brut ENTIER (déplié, mots RFC 2047 décodés) est
donc aussi stocké dans la colonne `raw_addresses`, cherchée avec les autres et jamais affichée : les
colonnes analysées servent l'affichage (nom, adresse), le texte brut garantit la recherche. Un champ que
le serveur a su analyser n'y écrit rien.

Les lignes écrites par une forme antérieure de l'indexeur sont rattrapées UNE fois par dossier et par
génération (`search_index_folders.address_catch_up_generation`, comparée à `ADDRESS_CATCH_UP_GENERATION`
dans `lib/searchIndexer.ts`, au premier tour où le dossier est complet) : seules les lignes dont une
colonne d'expéditeur ou de destinataire ne contient aucun `@` (vide, ou reste d'une analyse partielle —
l'ENVELOPE du serveur ne produit jamais cela) sont redemandées, par liste d'UID — jamais le dossier
entier. Génération 1 : destinataire ou expéditeur vide ; génération 2 : colonne d'adresse sans `@`, texte
brut non conservé. Une colonne qui a gardé un `@` mais perdu un mot de son en-tête (`<a@b<c@d>`), ou une
ligne dont seule la copie (`Cc`) a été perdue, n'est pas distinguable et n'est pas rattrapée : elle attend
une reconstruction du dossier (UIDVALIDITY changée, ou désactiver puis réactiver l'index).

**Ce qui n'est JAMAIS indexé** : le corps, une partie du corps, un aperçu du corps. L'indexeur n'envoie
qu'une seule forme de `FETCH` (UID, FLAGS, ENVELOPE, BODYSTRUCTURE, INTERNALDATE, RFC822.SIZE et la seule
section `BODY.PEEK[HEADER.FIELDS (From To Cc)]`) ; le banc `scripts/check-search-indexer.mjs`
journalise chaque commande du faux serveur et échoue sur un seul `BODY[`, `BODY.PEEK[` (autre que cette
section d'adresses) ou `RFC822` qui ne soit pas `.SIZE`, et vérifie qu'aucune colonne ne contient le
texte du corps synthétique.

**Pourquoi une table à part et pas `messages_cache`** : le tableau de bord, la liste « à traiter » et
les compteurs lisent `messages_cache` en supposant une FENÊTRE récente ; y verser 300 000 lignes
changerait leurs chiffres.

**Comment la base cherche** : sous-chaîne insensible à la casse, la sémantique de `SEARCH` IMAP, servie
par l'extension PostgreSQL `pg_trgm` (livrée avec l'image, `CREATE EXTENSION IF NOT EXISTS` au
démarrage) et un index GIN trigrammes par champ cherché (`SEARCH_INDEX_FIELD_SQL`). Si la base refuse
l'extension (droits), l'index ne peut pas être activé et la ligne le DIT (« Indisponible : l'extension
pg_trgm n'est pas installée ») — pas de repli silencieux sur le chemin IMAP.

**Le remplissage** (`lib/searchIndexer.ts`, lancé par le planificateur toutes les `INDEX_INTERVAL_MS`
= 2 min ; un tour encore en cours fait sauter le tick) : les boîtes activées sont traitées l'une après
l'autre, **une seule connexion IMAP par boîte** — la concurrence est ce qui ralentit tout le monde chez
IONOS, un tour n'en ajoute jamais. Par dossier :

1. **premier passage** (`complete = false`) : `UID SEARCH ALL` une fois, puis les enveloppes par lots
   de `INDEX_BATCH_SIZE` = 500 UID consécutifs ; le curseur `last_uid` est écrit après chaque lot, un
   redémarrage reprend où il s'était arrêté ;
2. **incrémental** (`complete = true`) : seulement `UID last_uid+1:*`. Piège IMAP, reproduit par le
   banc : `UID n:*` renvoie TOUJOURS le dernier message, même si `n` dépasse le plus grand UID — tout
   ce qui est lu est filtré sur `uid > last_uid` dans le code ;
3. **rapprochement** (toutes les `INDEX_RECONCILE_INTERVAL_MS` = 6 h, par dossier) : `UID SEARCH ALL`
   pour retirer les lignes des messages déplacés ou supprimés par un autre client, `UID SEARCH SEEN` /
   `FLAGGED` pour rafraîchir les deux drapeaux — trois listes d'UID, aucune enveloppe.

UIDVALIDITY changée → les lignes du dossier sont supprimées et il repart du premier passage. Dossier
disparu de `LIST` → ses lignes et son curseur disparaissent. Boîte injoignable → journal serveur,
erreur écrite sur sa ligne pour l'écran, le tour passe à la boîte suivante.

**Les écritures faites PAR SynapMail** (écran ou bot : suppression, déplacement, lu / non lu, étoile,
unitaires ou en lot, règles comprises) n'attendent pas le rapprochement : les fonctions de mutation de
`lib/imap.ts` tiennent l'index à jour au même endroit (un seul point par mutation) — la ligne source
d'un message supprimé ou déplacé disparaît tout de suite, les drapeaux sont réécrits. La destination
d'un déplacement arrive avec le tour incrémental suivant. Si la base refuse cette écriture alors que le
serveur a déjà accepté la sienne, la mutation reste un succès pour l'appelant : l'échec est journalisé
côté serveur et le rapprochement suivant remet la ligne d'équerre (au plus un intervalle de retard).

**La recherche, boîte indexée** (les trois portées, flux compris) : tout dossier `complete` est cherché
DANS LA BASE, avant qu'une connexion ne s'ouvre — mêmes termes, même ET entre termes, même OU entre
champs, même tri par date décroissante, même plafond, même `total` réel, même enveloppe de réponse.
Les dossiers encore en premier passage, et toute boîte non indexée, gardent le chemin IMAP, inchangé.
La réponse (chaque ligne du flux) porte le champ additif `index: { folders, syncedAt, unverified }` :
combien des dossiers cherchés la base a servis (`0` = IMAP pur, comme avant), la plus ancienne
synchronisation parmi eux, et les dossiers que le serveur a REFUSÉS pendant la recherche (voir
« Fraîcheur » ci-dessous ; vide quand tout a été vérifié).

**Fraîcheur** : la boîte de réception, le dossier des envoyés (usage spécial `\Sent`) et, en
`scope=folder`, le dossier demandé reçoivent EN PLUS une vérification IMAP de leur seule queue
`uid > last_uid` — un `SEARCH` borné à une plage d'UID, une seule connexion pour la requête — pour
qu'un mail arrivé ou envoyé depuis le dernier tour ne manque pas. Une boîte entièrement indexée coûte
donc une connexion (zéro quand aucun dossier « frais » n'est cherché), contre une par dossier avant.
**Les autres dossiers indexés ont au plus un tour de retard (2 min)**. Si le serveur refuse la queue
d'un dossier frais, la réponse de la base pour ce dossier est conservée — seule la queue manque — et
la réponse le DIT : `index.unverified` porte `{ folder, syncedAt }`, la date étant celle jusqu'à
laquelle l'index couvre le dossier. Un dossier SANS index que le serveur refuse y figure aussi, avec
`syncedAt: null` : rien de lui n'a été cherché. Jamais de repli silencieux : un bot qui lit « aucun
résultat » sait quels dossiers ce verdict ne couvre pas. Dans le flux, chaque ligne ne nomme que SON
dossier ; d'un seul tenant, la liste est l'union ; en portée « toutes les boîtes », chaque entrée porte
en plus `accountId`. En portée « ce dossier », un dossier indexé refusé rend sa réponse de la base
(200) avec l'entrée, au lieu d'une erreur ; sans index, l'erreur reste (rien à rendre).

**Vitesse, et le plafond assumé** (`scripts/check-search-by-index.mjs`, 200 000 lignes synthétiques,
PostgreSQL 16 local, la même requête SANS index — index interdits au planificateur — comme référence
dans le même run) : une recherche à deux termes répond en **13 ms** (224 correspondances, mêmes UID
que la référence à 112 ms). Un terme de **2 caractères** n'est pas servi par les trigrammes (il en
faut trois) : **117 ms** pour 20 000 correspondances, contre 212 ms sans index — plus lent qu'un vrai
terme, toujours très loin des secondes du serveur. `ponytail:` plafond connu ; le chemin d'évolution
serait un index bigrammes ou un minimum de 3 caractères, à décider sur une mesure réelle.

**Ce que ces chiffres ne disent pas** : ils viennent d'une base locale et de données synthétiques, pas
d'une boîte de 146 000 messages sur IONOS ; le temps du premier passage réel se mesure sur le
staging avant toute conclusion.

## Ce que la recherche ne dit pas

Elle ne cherche jamais dans le corps (voir plus haut), ni dans le CONTENU des pièces jointes — leurs
NOMS, oui, mais seulement pour une boîte indexée (`fields` le dit) ; un dossier que le serveur refuse
d'ouvrir est sauté sans faire échouer la recherche (sa réponse de la base, s'il en a une, est gardée)
et NOMMÉ dans `index.unverified`, et une boîte injoignable l'est aussi (`unreachable`). Le plafond de 200 résultats vaut **par dossier interrogé** : en portée large, la liste en
garde les 200 plus récents tous dossiers confondus, et `total` compte toutes les correspondances. Les mesures de cette page ont été
prises sur **IONOS** : un autre serveur peut répondre autrement, et rien ici ne permet de l'extrapoler.

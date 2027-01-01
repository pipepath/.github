---
name: repo-standards
description: Organización estándar de un repo de Pipepath: README índice, mapa docs/ para personas y para agentes, glosario, README por componente, CI canónica y plantilla de PR; incluye plantillas y el verificador. Usar al crear o renombrar un repo, al escribir o reorganizar documentación, o cuando el check `standards` falle.
---

# repo-standards: organización estándar de un repo de Pipepath

Un repo de Pipepath se entiende en pocos minutos sin leer código: un README que indexa, un mapa de
`docs/` que separa lo que leen las personas de lo que usan los agentes, un glosario y una CI igual en
todos los repos. El verificador (`verify.py`, en esta carpeta) comprueba la regla; las plantillas
(`templates/`) la cumplen de partida: un repo armado solo con ellas no tiene FAIL.

## Qué se estandariza

### Documentación

- **Archivos obligatorios:** `README.md`, `docs/README.md`, `.github/pull_request_template.md` y
  `.github/workflows/standards.yml`. `docs/glosario.md` es obligatorio desde que el repo tiene dos o más
  documentos para personas.
- **Primera línea:** el README, `docs/README.md` y cada documento para personas empiezan con un H1 y,
  justo después, un párrafo simple que dice qué es y para quién.
- **Largo:** el README avisa en 120 líneas y falla en 240. `docs/README.md` y cada documento para
  personas avisan en 150 y fallan en 300.
- **Mapa `docs/README.md`:** tiene las secciones `## Para personas` y `## Para agentes e implementación`.
  Todo documento para personas, incluido `docs/glosario.md`, aparece enlazado en el mapa. Quedan fuera de
  esa lista `docs/superpowers/` y los README de `.github/`, `.claude/` y carpetas ocultas.
- **README por componente:** cada carpeta de primer nivel con su propio `README.md` (plantilla
  `templates/component-README.md`) cuenta como documento para personas y debe estar en el mapa. No
  cuentan las carpetas `docs/`, `org-rules/`, `logs/`, `knowledge/`, `node_modules/` ni las que
  empiezan con punto.
- **Enlaces:** los enlaces y anclas internos tienen que existir.
- **Secciones del README (`readme-sections`):** el README de la raíz tiene, en este orden, `## Qué es`,
  `## Por qué existe`, `## Cómo funciona en 30 segundos`, `## Estado`, `## Qué leer` y `## Cómo empezar`.
  Puede sumar otras secciones entre ellas. Falla (FAIL) si falta alguna o está fuera de orden; con el
  interruptor de fase `README_SECTIONS_REQUIRED` en falso solo avisaría (WARN). Quedan exentos los repos con `org-rules/`.
- **Documentos de upstream de un fork:** lo que está en `docs/upstream/` no cuenta como documento para
  personas: no se les aplica el largo, la primera línea, el vocabulario de proceso ni los diagramas, y no
  hace falta listarlos en el mapa. Los enlaces hacia ellos sí se revisan.
- **Diagramas Mermaid:** como máximo 2 por documento y 12 nodos por diagrama. Se cuentan los nodos de
  `flowchart` y `graph` (ids de nodo) y los participantes de `sequenceDiagram`; los otros tipos de
  diagrama no se cuentan por nodos.
- **Sin vocabulario de proceso** en los documentos para personas: no se escribe "task N", "ruling",
  "ledger", "fix round", "controller", ids de agente ni nombres de rama de trabajo (`feat/`, `fix/`,
  `chore/`, `work/`). La revisión no distingue mayúsculas y minúsculas, e ignora código, comentarios
  HTML y destinos de enlaces.

### Integración continua

- **Runner canónico:** todo job usa el `runs-on` canónico (el de `templates/github/workflows/ci.yml`),
  salvo los que figuren en `.github/standards-allow.yml`.
- **Acciones fijadas:** todo `uses:` no local se fija por SHA de 40 hex **y** lleva al final un
  comentario `# versión` (ejemplo: `actions/checkout@<sha> # v7.0.1`). Quedan exentos `./…` y
  `docker://…@sha256:…`. Un `uses:` que no está en una sola línea (un bloque `|` o `>`, o un valor vacío que
  sigue en la línea de abajo) es FAIL, también en un job de `.github/standards-allow.yml`; lo mismo una línea
  que podría ser un `uses:` escrito de otra forma que la clave simple (entre comillas, una clave entre comillas
  dobles con escapes, `uses :`, una clave `?`, una etiqueta, un ancla, un alias o una clave `<<`); un valor entre
  comillas con escapes, como un ítem de matriz `"\\d+"`, no es una clave y no cuenta. Donde va un paso, la lista
  `steps:` o el job entero, cualquier mapping o lista en línea es FAIL; en otro lugar, solo si nombra `uses` o
  tiene un escape, alias, ancla, etiqueta, clave `?` o `<<`. Un `uses` dentro de un `with:` o un `env:` es una
  entrada o una variable, no una acción: no se revisa, salvo en un job que no se puede modelar, donde podría ser
  un paso.
- **Jobs que llaman a un workflow reutilizable** (`uses:` a nivel de job): se revisa el pin de la llamada y el de
  todo otro `uses` del job. Un job así solo puede tener `name`, `uses`, `with`, `secrets`, `strategy`, `needs`,
  `if`, `concurrency`, `permissions` y `cache-mode` (las claves que GitHub documenta para un job que llama a un
  workflow reutilizable): con `steps:`, un `uses:` de paso, `runs-on:` u otra clave es FAIL `workflow-parse`, que
  `.github/standards-allow.yml` no exime. Si no se puede
  modelar, es FAIL `runs-on` como cualquier job (salvo que figure en la lista de excepciones; en modo público,
  siempre); un bloque plegado `>` por sí solo no cuenta, porque su contenido se salta igual que el de un `|`.
- **Job `required`:** vive solo en `.github/workflows/ci.yml` (ni `ci.yaml` ni otro archivo), y su
  `needs` lista todos los demás jobs de ese archivo. Ningún otro job, en ningún archivo, puede llamarse
  `required` por id (en ninguna capitalización) ni por `name:`, tampoco con un `name:` con expresiones
  `${{ }}` que pueda dar `required`: sería un segundo check con ese nombre. Para que el agregado no falle
  abierto se acepta solo una de dos formas, y las dos llevan `if: always()` en el job. Cualquier otro `if:` es
  FAIL: sin `if:` (la antigua forma (a)) o con `success()`, GitHub salta el job cuando un `needs` falla; con
  `failure()`, cuando un `needs` se cancela y ninguno falla; con `${{ !cancelled() }}`, cuando se cancela la
  ejecución. Un job saltado se reporta como exitoso aunque sea un check requerido. Las formas aceptadas son
  (b) `if: always()` **y** un paso cuyo `run: |` (o `|-`; nunca `>`) es exactamente una de las dos formas
  canónicas: el bloque
  `if [ "${{ contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled') || contains(needs.*.result, 'skipped') }}" = "true" ]; then … exit 1; fi`
  (el de `templates/github/workflows/ci.yml`), o la de spawn-control (una variable de entorno
  `${{ needs.<job>.result }}` por cada `needs`, un `ok=false`, el `if` de evento y de `= "success"` que
  pone `ok=true`, y un `exit 1` final si `ok` no es `true`); o (c) **agregado por áreas**, para un repo
  que salta jobs a propósito según el área que cambió (por ejemplo `infra`): `required` tiene
  `if: always()` (solo ese) y necesita a un job llamado `ci`, la compuerta por áreas, que tiene a su vez
  `if: always()`, necesita a todos los demás jobs salvo `required` y no tiene `continue-on-error` ni
  `strategy`. El paso de `required` tiene como único `env` `CI_RESULT: ${{ needs.ci.result }}` y su
  `run: |` es exactamente
  `if [ "${{ contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled') }}" = "true" ]; then … exit 1; fi`
  seguido de `if [ "$CI_RESULT" != "success" ]; then … exit 1; fi` (cada `…` es un `echo` opcional). Así un
  job saltado solo pasa porque `ci` lo decidió. Para que nada cambie cómo corre el paso del chequeo, en las
  dos formas `required` tiene un solo paso y el `runs-on` canónico (aunque el job figure en
  `.github/standards-allow.yml`), no tiene `env:` ni `container:` (en la forma de spawn-control, las variables
  del `env:` del paso tampoco pueden tener los nombres que se listan a continuación), y el workflow no tiene
  `defaults.run.shell` ni, en su `env:`, `BASH_*`, `ENV`, `PATH`, `LD_*`, `DOCKER_*`, `SHELLOPTS`, `BASHOPTS`,
  `IFS`, `PS4`, `GLOBIGNORE`, `CDPATH`, `CI_RESULT` o nombres que no sean simples. En la forma (c), además,
  `required` tiene solo las claves `name` (si existe, `required`), `needs`, `if`, `runs-on`,
  `timeout-minutes` y `steps`; `ci` no es una llamada a un workflow reutilizable ni tiene pasos con
  `continue-on-error`; y ningún otro job se llama `ci` (ni con otra capitalización ni como `name:`). Lo que
  hacen los pasos de `ci` no se verifica: es la decisión del repo. Un `echo ok`, un chequeo solo de `failure` (una
  cancelación se cuela), un `|| true` o cualquier otra forma es FAIL. El paso y el job no pueden tener
  `continue-on-error`, `shell:`, `working-directory`, `timeout-minutes: 0` ni `strategy`, y el paso no
  puede tener `if:`.
- **gitleaks:** queda cubierto de una de dos maneras. (1) **Estructural:** `.github/workflows/standards.yml`
  llama al workflow central, que corre gitleaks con la imagen fijada por digest sobre el historial
  completo del repo que llama (`fetch-depth: 0`, `persist-credentials: false`) con código que el repo no
  puede editar. Ese archivo debe disparar en `pull_request` (sin filtros: ni `paths`, `paths-ignore`,
  `branches`, `branches-ignore` ni `types`) y en `push` a `main` (sin filtros salvo `branches: [main]`),
  y llamar al workflow central fijado por SHA de 40 hex con comentario de versión, sin `if:` ni
  `continue-on-error`. (2) **Job local** con exactamente esta forma (una lista de pasos con solo
  `actions/checkout` y el paso del escaneo, y el escaneo en **una sola línea**): 
  `docker run --rm -v "$PWD:/repo" ghcr.io/gitleaks/gitleaks:vX.Y.Z@sha256:<64 hex> git /repo [--redact] [--verbose] [--config <ruta>]`.
  El job necesita un checkout con `fetch-depth: 0` antes, y ni él ni el workflow ni el paso pueden usar
  `shell:` o `defaults.run.shell`, `continue-on-error`, `timeout-minutes: 0`, `working-directory`, `env:`
  (ni `DOCKER_*`, `BASH_ENV`, `PATH`, `LD_*` en el `env:` del workflow), claves duplicadas, construcciones
  YAML no modeladas (flow sequences o mappings salvo `with: { fetch-depth: 0 }`, anclas, etiquetas), un
  `if:` en el job o en el paso, ni documentos múltiples. El workflow donde vive debe tener los mismos
  disparadores que `standards.yml`. Es una lista cerrada, no una lista de trucos prohibidos.
- **Excepciones de gitleaks:** el escaneo central **ignora** el `.gitleaks.toml` del repo, su
  `.gitleaksignore` y los comentarios `gitleaks:allow` en línea; el verificador no lee ningún
  `.gitleaks.toml`. La configuración sale solo de `pipepath/.github`: `gitleaks/base.toml` (reglas por
  defecto) más, si existe, `gitleaks/allow/<repo>.toml`. Una excepción para un repo se pide con un PR a
  `pipepath/.github` que agregue una entrada `[[allowlists]]` en ese archivo, con `paths` anclados
  (`^…$`) **y** `commits`, `regexes` o `targetRules`, y un comentario con el motivo en cada entrada. El
  CI de ese repo carga cada archivo contra la imagen fijada, así que uno malformado falla el PR. El
  `.gitleaks.toml` propio de un repo solo afecta a su job local de gitleaks, si lo tiene.
- **Check central `standards`:** corre desde su propio workflow, `.github/workflows/standards.yml`, que
  llama al workflow reutilizable de `pipepath/.github` y no le pasa `secrets:` (tampoco `secrets: inherit`;
  es FAIL `standards-workflow`). Como `needs` no puede apuntar a un job de otro
  archivo de workflow, `standards` se marca como check requerido **junto a** `required` en la protección
  de rama; no va dentro de `required.needs`.
- **Estructura del workflow:** solo cuentan los archivos `.github/workflows/*.yml` y `*.yaml` de primer
  nivel (los demás GitHub no los ejecuta). Un job repetido, una clave repetida (en el archivo, en un job o
  en un paso), un `needs` a sí mismo, a un job que no existe o con ciclo, un archivo con varios
  documentos YAML, una línea `---` o `...` con algo más que un comentario, y un archivo sin ningún job que se
  pueda leer son FAIL: GitHub y este analizador podrían leerlos distinto, o GitHub rechazaría el workflow.
- **Lo que el analizador no modela** produce **FAIL**, nunca WARN. Dentro de `jobs:`, toda línea que no
  sea contenido de un bloque `|`, un ítem de `needs`, un escalar simple en una lista o un `clave: valor`
  con clave simple (`[A-Za-z0-9_.-]`, sin espacio antes de `:`) hace que el job no se pueda modelar: claves
  entre comillas o con escapes, `clave : valor`, claves complejas `?`, bloques plegados `>`, flow
  mappings salvo en `with`, `env` y `permissions`, un `name:` del job que no sea un escalar de una línea sin
  escapes, matrices y `runs-on` como lista. Un id de job con escapes, un tab en la indentación, un separador
  de línea Unicode (U+0085, U+2028, U+2029) o un carácter de espacio que no sea el espacio o el tab (como
  U+00A0 o U+3000) en cualquier parte del archivo, y un `defaults:` o `env:` del workflow que no sea un mapping
  de bloque con claves simples hacen que no se pueda modelar el archivo entero, igual que uno ilegible o sin
  ningún job reconocible: el check bloquea, así que ante la duda falla. Lo que queda fuera del subconjunto de YAML
  de abajo es FAIL `workflow-parse` del archivo entero, en cualquier sección (`on:`, `jobs:`, `env:`, …), y la lista
  de excepciones no lo exime; en `on:`, además, el `on:` no se puede modelar. Un job que no se puede modelar solo se
  acepta si su clave exacta `<archivo>/<job>` figura en `.github/standards-allow.yml` con motivo, y aun así se
  revisa el pin de todo `uses` que aparezca en sus líneas (también dentro de bloques `|`, y también las claves que
  podrían ser un `uses:` escrito de otra forma), porque el parser pudo leer mal dónde empieza un paso. Ese FAIL cita
  la línea y dice que todo `uses:` del job (también en sus scripts `run`) se revisa; reescribirlo en estilo de
  bloque es la salida.
- **Subconjunto de YAML que el check acepta** (el check no intenta leer YAML como libyaml: rechaza lo que no
  modela). Cada línea, fuera del contenido de un bloque `|`/`>`, es ítems `- ` opcionales, una clave (simple o
  entre comillas) seguida de `: ` si la hay, y un valor que sea:
  - un escalar simple que termina en su línea (puede llevar `&&`, `!=`, `*`, comillas o corchetes en el medio,
    como `run: test -f a && echo "ok"` o `if: github.ref != 'refs/heads/main'`). Una línea siguiente con más
    sangría que su clave (o que su `- `) sería su continuación para YAML, también si empieza con `- `, y es FAIL;
    un comentario con más sangría no cuenta;
  - un bloque `|` o `>` (su contenido, más sangrado, no se lee como estructura);
  - un valor entre comillas que cierra en la misma línea, seguido a lo sumo de un comentario;
  - una colección en línea `[a, b]` o `{clave: valor, otra: valor}` que abre y cierra en la misma línea, sin nada
    anidado, con `,` entre ítems y `: ` (dos puntos y espacio) entre clave y valor. Cada ítem, clave o valor es una
    palabra simple (letras, dígitos y `_ . / @ $ ( ) - *`, con espacios en el medio; sin `:` ni `#`, y que no
    empiece con `*`, `@` o `- `), o un texto entre comillas simples sin `'` adentro o entre comillas dobles sin
    `"` ni `\` adentro. Sirven `needs: [build, test]`, `with: { fetch-depth: 0, persist-credentials: false }`,
    `tags: ['v*']` y `{}`.

  Es FAIL `workflow-parse`, entre otros:
  - un ancla `&x`, un alias `*x`, una etiqueta `!x`, `!!str` o `!<…>`, o una clave `<<:` donde empieza una clave
    o un valor; por ejemplo, `if: !cancelled()` sin `${{ }}`;
  - una comilla o una colección que no cierra en su línea;
  - texto después de un valor entre comillas;
  - un valor que empieza con `%`, `@`, `` ` ``, `,`, `]` o `}`;
  - una colección anidada o con `#`, `?`, una coma final o un `:` sin espacio, como `{a: [b]}`, `[a:b]` o
    `schedule: [{cron: '0 6 * * 1'}]`.

  Lo que no entra se escribe en estilo de bloque (una clave por línea y listas con `- `).

- **Herramientas comunes (`shared-tools`):** los repos usan las acciones de `pipepath/.github/actions/`
  y no copias propias. Falla (FAIL; con el interruptor `SHARED_TOOLS_REQUIRED` en falso solo avisaría) si existe
  `scripts/ci/dependency-age.ts` o `scripts/ci/coverage-ratchet.ts`; si el repo tiene en la raíz `pnpm-lock.yaml`,
  `package-lock.json` o `go.sum` y su `ci.yml` no tiene un job `dependency-age` que use
  `pipepath/.github/actions/dependency-age@<sha> # <versión>`; si ese job, o el paso de la acción, tiene un
  `continue-on-error` que no sea `false`; si el job tiene un `if:` que no sea exactamente
  `github.event_name == 'pull_request' || github.event_name == 'push'` (otro podría saltarlo en un PR); si el
  paso de la acción tiene un `if:` que no sea ese mismo o `github.event_name != 'workflow_dispatch'`; si el job
  tiene `needs:` (si un job necesitado falla o se salta, GitHub salta `dependency-age`); si `ci.yml` no dispara en
  `pull_request`, le da un valor en línea que no sea vacío, `null` o `~`, o lo filtra por algo que no sea `types`
  (que debe incluir `opened`, `synchronize` y `reopened`); o si algún `uses:` de una acción común en un
  workflow de primer nivel tiene un SHA distinto del que fija `standards.yml` para el workflow central.
  Quedan exentos los repos con `org-rules/` y el repo `.github`, que usa sus acciones de forma local.

### Acciones comunes

Lo que es igual en todos los repos vive como acción compuesta en `pipepath/.github/actions/` (reglas 14 y
16) y no se copia al repo. Cada `uses:` se fija al mismo SHA que el workflow central de `standards.yml`,
con el comentario `# set by /sync-repos`; `/sync-repos` mueve los dos juntos. Un cambio en una acción se
distribuye con una versión nueva de este skill.

- **`dependency-age`** (regla 16): un job propio en `ci.yml`, dentro de `required.needs` y sin `needs:` propio,
  con un paso que use la acción (puede tener otros pasos, como spawn-web y spawn-protocol).
  La acción hace su checkout, calcula la base (la del PR o el commit anterior del push) y falla cerrado si
  no puede.

  ```yaml
  dependency-age:
    runs-on: <expresión canónica>
    timeout-minutes: 15
    permissions:
      contents: read
    steps:
      - uses: pipepath/.github/actions/dependency-age@<sha> # set by /sync-repos
        # with: { lockfile: package-lock.json }            # si el repo tiene los dos lockfiles
        # with: { allow-missing-base-lockfile: 'true' }    # solo en el PR que crea o cambia de lockfile
  ```

  En local, antes de abrir el PR, desde la raíz del repo y con un checkout de `pipepath/.github` en `$GH`:

  ```bash
  npm ci --prefix "$GH/actions/dependency-age" --ignore-scripts --no-audit --no-fund
  node "$GH/actions/dependency-age/src/main.ts" --base origin/main
  ```

- **`coverage-ratchet`** (regla 10): un paso del job que corre las pruebas, después de generar la
  cobertura del PR y la de la base. Necesita Node 24 en el `PATH`.

  ```yaml
  - uses: pipepath/.github/actions/coverage-ratchet@<sha> # set by /sync-repos
    with:
      base-summary: ${{ runner.temp }}/base/coverage/coverage-summary.json
      base-root: ${{ runner.temp }}/base
      critical-prefixes: src/lib/, src/config/   # por defecto src/; none deja un solo grupo
  ```

Lo que describe un servicio concreto (rutas, bindings, hosts, smoke tests, `openapi-lint`, `dist-digest`)
sigue en `scripts/ci/` del repo.

### Convenciones para repos nuevos

Las plantillas las traen; los repos que existían el 2026-12-20 no se renombran (regla 14).

- Pruebas unitarias y de integración en `test/`, end-to-end en `e2e/`.
- Un solo workflow de despliegue, `.github/workflows/deploy.yml`, con los jobs `preview` y `production`.
- Scripts de CI propios en `scripts/ci/`.
- TypeScript con pnpm (`packageManager` común) y Node de `.nvmrc` común (regla 16).

### Ficha del catálogo

Cada repo se describe en una ficha de catálogo: `catalog.mdoc` en la raíz, o uno o más `catalog/*.mdoc`
(no cuentan subcarpetas ni otras extensiones). Es un archivo Markdoc que abre con un bloque de frontmatter
entre líneas `---`.

- Campos obligatorios, de una sola línea y no vacíos: `name`, `kind`, `summary`, `product`, `status`,
  `owner` y `repo`.
- `kind` es uno de `api`, `service`, `site`, `package`, `resource`, `doc`. Con `kind: api` también es
  obligatorio `openapi`.
- `status` es uno de `production`, `building`, `experimental`, `retired`. Los valores distinguen mayúsculas.
- `used_by` está prohibido: el catálogo lo calcula.
- Quedan exentos `.github`, `workspaces-hub` y los repos `*-workspace`.
- Fase actual: obligatoria. Falta de ficha se informa como FAIL.
- El verificador solo revisa lo mínimo; la validación completa la hace el build del catálogo.

### Plantilla de PR

`.github/pull_request_template.md` con las secciones `## Qué cambia`, `## Cómo se probó` y `## Spec`.

## Cómo aplicarlo a un repo

1. Copia las plantillas: `templates/catalog.mdoc` a `catalog.mdoc`; `templates/README.md` a `README.md`; `templates/docs/README.md` y
   `templates/docs/glosario.md` a `docs/`; `templates/github/pull_request_template.md` a `.github/`;
   `templates/github/workflows/standards.yml` y `templates/github/workflows/ci.yml` a `.github/workflows/`. Para cada componente con README
   propio, usa `templates/component-README.md`.
2. Rellena todos los `<…>`. Cada comando que escribas se prueba contra el código antes de dejarlo en el
   documento; un comando que no corre es peor que ninguno.
3. Lista en `docs/README.md` cada documento para personas, glosario y READMEs de componente incluidos.
4. En `ci.yml`, reemplaza el job `test` de relleno (su comando está marcado `PLACEHOLDER`) por los jobs
   que correspondan y agrégalos a `required.needs`. Conserva el runner canónico, las acciones fijadas
   por SHA con su comentario de versión, el job `dependency-age`, el job `gitleaks` y el job `required`.
   Si el repo mide cobertura, usa la acción `coverage-ratchet` (sección «Acciones comunes»).
5. El SHA del workflow central en `standards.yml` lo fija `/sync-repos`; no lo edites a mano.
6. Verifica (siguiente sección) y corrige hasta que no haya FAIL.

`templates/central/repo-standards.yml` es el workflow reutilizable que vive en `pipepath/.github` (un repo
público); los repos no lo copian. Hace checkout del repo que llama y de `pipepath/.github` en el commit del
workflow llamado (`job.workflow_sha`), y ejecuta el verificador con la `VERSION` de esa copia. Ambos jobs
corren Python con `-I`. El job `gitleaks` nunca lee la configuración del repo que llama: compone con `cat`
`gitleaks/base.toml` y, si existe, `gitleaks/allow/<nombre>.toml` (el nombre es `github.repository` sin
`pipepath/`, pasado por `env:`, validado con `^[A-Za-z0-9_.-]+$` y distinto de `.` y `..`; otro dueño u otro
nombre recibe solo la base) en `$RUNNER_TEMP`, y la monta de solo lectura en la imagen fijada (`--config`).
Antes del escaneo neutraliza los otros controles que controla el repo (comprobado con la imagen fijada):
gitleaks carga solo `<repo>/.gitleaksignore` aunque se pase `--gitleaks-ignore-path`, así que se borra de la
copia de trabajo (el escaneo lee el historial) y la opción apunta a un archivo vacío central; un
`.gitattributes` con `* -diff` oculta los parches de `git log -p`, así que `.git/info/attributes` fuerza
`* diff` (a costa de más tiempo de escaneo y posibles hallazgos extra en binarios: falla cerrado); los
comentarios `gitleaks:allow` se ignoran (`--ignore-gitleaks-allow`); el historial es explícito
(`--log-opts="--full-history --all"`). `docker` corre con `env -i` (solo `PATH` y `HOME`) y `--config` gana
sobre `GITLEAKS_CONFIG`. El workflow no tiene `inputs`: el repo que llama es el commit del evento y el
central está fijado a `job.workflow_sha`. En un runner en contenedor con el demonio Docker del host, los
montajes pueden no existir en el host: el escaneo falla cerrado, no abierto. El verificador solo lee archivos
del repo que llama: un test impide `subprocess`, `exec`, `eval`, importación dinámica y similares en
`verify.py` y `standards/`.

**Repos públicos.** Un repo público nunca debe llegar a los runners propios. El runner canónico cae a los
hospedados solo mientras `PIPEPATH_RUNNER` no está definida (infra lo garantiza para los públicos). La
opción `verify.py --repo-private VALOR` falla cerrado: solo el valor exacto `true` aplica las reglas de repo
privado; sin la opción, vacío, `false`, `True`, ` true` o cualquier otro valor aplican las reglas públicas, en
las que es FAIL `runs-on` todo job cuyo `runs-on` no sea exactamente la expresión canónica (un `self-hosted`,
una etiqueta `pipepath-`, un runner hospedado literal o una matriz), incluidos los de
`.github/standards-allow.yml` y los que no se pueden modelar. Un valor que no sea `true` ni `false` agrega
además un WARN `visibility` (se trató como público). El workflow central pasa
`github.event.repository.private` por `env:`. Una ejecución local sin la opción usa las reglas públicas: añade
`--repo-private true` solo si el repo es privado y tiene excepciones `runs-on` legítimas.

**Archivos locales de gitleaks.** El escaneo central no honra `.gitleaksignore` ni `.gitleaks.toml` del repo.
El check `gitleaks-local` falla si alguno existe (de cualquier tipo, sin leer su contenido) y
`pipepath/.github` no tiene `gitleaks/allow/<repo>.toml`. Cómo corregirlo: mueve las excepciones a ese
archivo con un PR a `pipepath/.github` (rutas ancladas, un motivo por entrada) y borra los archivos locales.
Recibe `--central-gitleaks DIR` (el directorio `gitleaks/` de `pipepath/.github`) y `--repo-name NOMBRE`
(válido con `^[A-Za-z0-9_.-]+$`, distinto de `.` y `..`); si falta alguno o el nombre no es válido, solo
avisa (WARN) que no puede confirmar el archivo central. El job `verify` del workflow central deriva el nombre
igual que el job `gitleaks` y pasa ambas opciones.

## Cómo verificar

```bash
python3 .claude/skills/repo-standards/verify.py . --repo-name <nombre-del-repo> --format text
```

Códigos de salida: 0 sin FAIL, 1 con algún FAIL, 2 error de uso (por ejemplo, la ruta no es una
carpeta). Los WARN no bloquean, pero conviene revisarlos. Un documento que no se puede leer (no es UTF-8,
es una carpeta o un enlace roto) produce un WARN `unreadable` una sola vez, y las demás revisiones lo
omiten. Un workflow ilegible es FAIL (`workflow-parse`).

### Versión del skill

`.claude/skills/repo-standards/VERSION` lo escriben `/sync-rules` y `/sync-repos`; nunca se edita a
mano. El check central `standards` pasa su propia `VERSION` con `--version`, y la revisión
`skill-version` falla si la copia del repo es distinta (o no existe): la solución es correr
`/sync-repos`. Sin `--version`, esa revisión no corre.

## Nombres de repos

El nombre dice qué es el repo sin abrirlo. Se elige con esta tabla antes de crear o renombrar:

| Tipo | Nombre | Ejemplos |
|---|---|---|
| Sitio (sirve un host) | el del host: el subdominio, o `home` para el dominio raíz | `home` (pipepath.com), `brand` (brand.pipepath.com), `docs` (docs.pipepath.com) |
| Pieza de un producto | `<producto>-<pieza>` | `spawn-agent`, `spawn-relay`, `spawn-web` (la app web del producto) |
| Servicio de API de la plataforma | `<namespace>-api`, por su espacio de rutas en `api.pipepath.com` | `waitlist-api` (`/waitlist/v1/*`), `auth-api` (`/auth/v1/*`) |
| Framework o librería compartida | un nombre propio, nunca una palabra de tipo | `tileset` (el sistema de diseño) |
| Workspace | `<ámbito>-workspace` | `pipepath-workspace`, `spawn-workspace` |
| Meta de la organización | el de GitHub o su función | `.github`, `infra`, `workspaces-hub` |

La API de un producto no es un servicio de plataforma: vive en su componente (`spawn-control` sirve `/spawn/v1/*`).

Forma: minúsculas, dígitos y guiones simples. Sin el prefijo `pipepath-` (la organización ya es el
espacio de nombres); la única excepción es `pipepath-workspace`. Sin sufijos que describen la
tecnología en vez de la cosa: `-app`, `-site`, `-landing`, `-repo`. `-web` queda reservado para la app
web de un producto (`<producto>-web`): un sitio nunca es `<algo>-web`.

### Crear o renombrar un repo

1. Elige el nombre con la tabla. Si el tipo no está claro, pregunta al dueño antes de tocar infra.
2. Créalo o renómbralo solo desde `pipepath/infra` (`stacks/github`, regla 13), con plan y apply. Un
   renombre es una actualización en el mismo recurso: el plan nunca muestra un destroy del repo (usa
   bloques `moved` cuando cambia la clave).
3. Mueve sus secretos y variables (`stacks/secrets`, `stacks/github`) en el mismo cambio de infra.
4. Nunca le des a un repo nuevo el nombre viejo de otro: la redirección de GitHub desde ese nombre deja
   de funcionar.
5. Actualiza el workspace: ruta y URL del submódulo, la tabla de repos de `CLAUDE.md`, `README.md`, la
   hoja de ruta y `knowledge/`. Los logs, planes y specs históricos conservan el nombre viejo.
6. Actualiza los metadatos que nombran el repo (`repository.url` de cada paquete) en el siguiente release.

### Qué revisa el verificador

La revisión `repo-name` usa `--repo-name` (el check central lo pasa solo). Falla si el nombre rompe la
forma, lleva el prefijo o un sufijo prohibido, termina en `-workspace` sin carpeta `org-rules/`, o si el
repo tiene `org-rules/` y `.gitmodules` pero su nombre no termina en `-workspace` (salvo
`workspaces-hub`). `.github` queda fuera. Sin un `--repo-name` válido avisa (WARN) y no revisa. Si un repo es
sitio o pieza de producto lo decide la revisión del PR, no el verificador.

## Excepciones

Un job puede usar otro `runs-on`, o ser uno que el analizador no sabe modelar, si figura en
`.github/standards-allow.yml`, una línea por job con la forma `<archivo>/<job>: motivo`. La clave debe
coincidir exacta (archivo y job completos, no un prefijo) y la línea sin motivo no cuenta. La excepción
no exime de `gitleaks`, `required` ni de las acciones fijadas.

```yaml
# .github/standards-allow.yml
ci.yml/build-macos: necesita un runner macOS para compilar la app
```

## Modelo de amenaza y límites conocidos

El verificador es un **check de conformidad**: detecta desvíos y errores de buena fe de miembros y
agentes de confianza. No es una frontera de seguridad frente a un adversario: quien tiene permiso de
escritura en un repo puede quitar el workflow. Por eso lo que importa se hace estructural (el workflow central corre gitleaks por su cuenta) y
lo que el analizador acepta es una lista cerrada de formas canónicas, no una lista de trucos prohibidos.

Límites conocidos, aceptados bajo ese modelo:

- El analizador lee líneas, no YAML completo: otras construcciones exóticas (por ejemplo, un `run:` en
  varias líneas de texto plano continuado) se rechazan o se ignoran según el caso; no se persiguen más
  variantes.
- No comprueba que el SHA del workflow central en `standards.yml` sea el más reciente: eso lo mantiene
  `/sync-repos`. Solo exige que sea un SHA de 40 hex con comentario de versión y del workflow correcto.
- No juzga que los jobs reales (`test`, etc.) prueben algo, ni que `required` agregue jobs de otros
  archivos de workflow.
- Un job que otro `needs` que se salta también se salta; el chequeo `skipped` del agregado lo cubre, pero
  el verificador no recorre el grafo de condiciones.
- La excepción de `standards-allow.yml` solo exime del `runs-on` y de lo que el analizador no modela;
  no exime de gitleaks, de `required` ni de las acciones fijadas.

## Qué no hacer

- No edites esta copia del skill en un repo: `/sync-repos` la reemplaza. Un cambio al estándar se hace
  en el hub y se distribuye.
- No metas vocabulario de proceso (tareas, rondas de revisión, nombres de rama, ids de agente) en los
  documentos para personas; eso vive en los planes y en la bitácora.
- No dejes un documento para personas fuera del mapa `docs/README.md`.
- No fijes una acción por etiqueta (`@v4`) ni omitas el comentario de versión.
- No agregues una excepción sin motivo escrito.

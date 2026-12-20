# Acciones comunes

Dos acciones compuestas de `actions/` que reemplazan los scripts `scripts/ci/dependency-age.ts` y `scripts/ci/coverage-ratchet.ts`, que antes se copiaban a mano en cada repositorio y se desviaban entre sí. Son para quien mantiene el CI de un repositorio de la organización.

Cada repositorio las llama desde su `ci.yml`, fijadas por SHA de 40 caracteres con un comentario de versión. Este repositorio es público: las acciones solo leen archivos del repositorio que las llama y consultan el registro público de npm.

## Antigüedad de dependencias (`actions/dependency-age`)

Falla si un PR o un push agrega o cambia una dependencia de terceros publicada hace menos de 14 días (regla 16). Los paquetes `@pipepath/*` que el lockfile resuelve desde GitHub Packages y los módulos Go `github.com/pipepath/*` están exentos. Lee `pnpm-lock.yaml`, `package-lock.json` y `go.sum`.

El job que la llama tiene un solo paso:

```yaml
dependency-age:
  runs-on: ${{ fromJSON(((github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && github.actor != 'dependabot[bot]' && vars.PIPEPATH_RUNNER) || '"ubuntu-24.04"') }}
  timeout-minutes: 15
  permissions:
    contents: read
  steps:
    - uses: pipepath/.github/actions/dependency-age@<SHA de 40 caracteres> # <versión>
```

La acción hace el checkout, calcula la base (la base del PR, o `github.event.before` en un push) y falla si no puede determinarla. Instala su propia dependencia con `npm ci --ignore-scripts`, desde un lockfile que vive en la acción y no en el repositorio que la llama.

| Entrada | Para qué sirve |
|---|---|
| `lockfile` | `pnpm-lock.yaml`, `package-lock.json` o la ruta de un `go.sum` (por ejemplo `servicios/api/go.sum`). Vacío por defecto: usa el único `pnpm-lock.yaml` o `package-lock.json` que haya en la raíz y falla si no hay ninguno o hay los dos; un `go.sum` de la raíz se elige solo si no hay ninguno de los dos, así que para revisarlo junto a un lockfile de JavaScript hay que indicarlo aquí |
| `allow-missing-base-lockfile` | `'true'` deja pasar una base sin el lockfile (lockfile nuevo o cambio de gestor de paquetes) y revisa todas las entradas. Por defecto `'false'` |

La línea de éxito es `dependency-age: N lockfile entries added since <base>, all at least 14 days old.` y cada falla se imprime como `dependency-age: <nombre>@<versión> published <fecha>, less than 14 days ago; pin or override to <nombre>@<versión>`.

En `go.sum` la antigüedad no sale de `proxy.golang.org/.../@v/<versión>.info`: ese `Time` es la fecha del commit de la etiqueta, y quien controla el módulo puede etiquetar una versión nueva sobre un commit antiguo y pasar la regla de 14 días. La acción usa en cambio la base de checksums de Go (`sum.golang.org`), un registro de solo agregado cuyo número de registro asigna la propia base, no el autor:

1. Una vez por ejecución pide a `index.golang.org` una página de versiones vistas por primera vez hace unos 14 días (`since` = ahora − 14 días − 1 hora, `limit=10`; la fecha la fija el proxy), toma la primera cuyo `Timestamp` ya tiene 14 días y consulta su número de registro en `sum.golang.org` (`R_ref`). Si esa consulta falla prueba la siguiente; si ninguna sirve, la acción falla.
2. Por cada `módulo@versión` nuevo o cambiado consulta `https://sum.golang.org/lookup/<módulo>@<versión>` (con el escape de rutas de Go: cada mayúscula pasa a `!` y minúscula, en el módulo y en la versión; las pseudo-versiones y `+incompatible` van igual). Si su registro es menor que `R_ref`, entró a la base hace al menos 14 días y pasa; si es mayor o igual, falla con `entered the Go checksum database less than 14 days ago (record <r>, reference <R_ref> from <fecha>)`. Una versión que se descargó por primera vez hace poco cuenta como nueva aunque su etiqueta sea antigua: es intencional.
3. Una versión cuenta como nueva o cambiada si alguna de sus líneas de `go.sum` (la de código o la de `/go.mod`) no es idéntica a la de la base: un hash cambiado, o una línea de código agregada a una versión que solo tenía la de `/go.mod`, también se revisan. Cada hash de la cabeza se compara con el de la misma clase en el registro; una diferencia, o una línea que el registro no tiene, falla con `go.sum hash differs from the Go checksum database`.

Las respuestas se leen de forma estricta (un id decimal y líneas `<módulo> <versión>[/go.mod] h1:<hash>` que nombren exactamente ese módulo y versión). Un estado distinto de 200 (404 y 410 incluidos), un cuerpo mal formado o de más de 1 MiB, un tiempo de espera o un error de red hacen fallar la acción con el `módulo@versión` en el mensaje. No se usan `GOPROXY`, `GONOSUMDB` ni similares, para que el resultado no dependa del runner. No se verifica la nota firmada del árbol: la raíz de confianza es TLS hacia `sum.golang.org`, el mismo nivel que el registro de npm sobre HTTPS. Los módulos `github.com/pipepath/*` (privados, ausentes de la base) están exentos.

En repositorios npm, el `.npmrc` de la cabeza solo puede traer ajustes que no cambian de dónde se descargan los paquetes: las claves simples permitidas (`save-exact`, `engine-strict`, etc.), `registry` con el registro público, `min-release-age` y `min-release-age-exclude[]` (la protección de antigüedad de npm), `strict-allow-scripts=true|false`, `@pipepath:registry` apuntando exactamente a GitHub Packages y `//npm.pkg.github.com/:_authToken=${NOMBRE_DE_VARIABLE}`. Un token literal, otro registro, otro ámbito o cualquier otra línea hacen fallar la acción.

Para leer otro tipo de lockfile se agrega un lector en `actions/dependency-age/src/` y se lista en `READERS` de `main.ts`. El resto no cambia.

## Cobertura que no baja (`actions/coverage-ratchet`)

Compara el `coverage/coverage-summary.json` de Vitest del PR con el de la rama base, por grupo: el repositorio, cada prefijo crítico (por ejemplo `src/`) y cada `packages/<id>/`. Falla si cualquier métrica baja. Cada repositorio corre sus pruebas y las de la base; la acción solo compara y escribe el resumen del job.

Los archivos de la base que ya no existen en el checkout actual (el PR los elimina) se dejan fuera del lado de la base, porque su cobertura no es una regresión del código que queda; el resumen indica cuántos son (`Left out of main's side: N files this change deletes.`). Un archivo que sigue existiendo pero ya no se mide sigue contando en la base, así que dejar de medirlo sí falla.

```yaml
- uses: pipepath/.github/actions/coverage-ratchet@<SHA de 40 caracteres> # <versión>
  with:
    base-summary: ${{ runner.temp }}/base/coverage/coverage-summary.json
    base-root: ${{ runner.temp }}/base
    critical-prefixes: src/lib/, src/config/
```

| Entrada | Para qué sirve |
|---|---|
| `current-summary` | Resumen actual. Por defecto `coverage/coverage-summary.json` |
| `current-root` | Carpeta donde corrió Vitest. Por defecto el workspace |
| `base-summary`, `base-root` | Resumen de la base y la carpeta donde se generó (obligatorios) |
| `allow-missing-base` | `'true'` deja pasar si la base aún no tiene resumen (arranque). Por defecto `'false'` |
| `critical-prefixes` | Carpetas o archivos, separados por coma o salto de línea, que se miden aparte del total. Por defecto `src/`. `none` deja todo el repositorio en un solo grupo |

Necesita Node 24 en el `PATH`, el que deja el `setup-node` del repositorio.

## Cómo se prueban y cómo se actualizan

Las pruebas usan el ejecutor integrado de Node (`node --test`), sin herramientas de desarrollo, y el job `actions` de `.github/workflows/ci.yml` las corre. Tienen lockfiles de ejemplo de pnpm, de npm y de Go (`go.sum`) en `actions/dependency-age/test/fixtures/`.

Un cambio a una acción solo llega a un repositorio cuando su `ci.yml` apunta al SHA nuevo. Las dependencias de las acciones cumplen la misma regla de 14 días que exigen a los demás.

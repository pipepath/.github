# Mapa de la documentación

Qué hay en `docs/` y para quién es cada cosa. Si recién llegas, empieza por el [README del repo](../README.md).

## Para personas

Se leen en pocos minutos y no piden conocer el código.

| Documento | Para quién | Qué cuenta |
|---|---|---|
| [README del repo](../README.md) | Todos | Qué es el repositorio central, por qué existe y su estado |
| [README del verificador](../repo-standards/README.md) | Quien mantiene el estándar | Qué es la copia del verificador, cómo se actualiza y qué significa `VERSION` |
| [README de gitleaks](../gitleaks/README.md) | Quien mantiene un repositorio de la organización | Qué configuración usa el escaneo de secretos central y cómo pedir una excepción |
| [Acciones comunes](acciones-comunes.md) | Quien mantiene el CI de un repositorio | Cómo llamar a las acciones de antigüedad de dependencias y de cobertura, qué entradas tienen y cómo se prueban |
| [Glosario](glosario.md) | Todos | Los términos que usan estos documentos |

## Para agentes e implementación

Estos documentos son insumo para implementar: largos, precisos y escritos para agentes. No hace falta
leerlos para entender el repo.

- [Plan de estándares centrales](superpowers/plans/2026-10-17-central-standards.md): el plan paso a paso de este repo.
- [Spec del estándar de repositorios](https://github.com/pipepath/workspaces-hub/blob/main/docs/superpowers/specs/2026-10-17-pipepath-repo-standards-design.md): vive en el repositorio privado `workspaces-hub`; el enlace requiere acceso a la organización.

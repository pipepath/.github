# Glosario

Los términos que usan los documentos de este repo, en orden alfabético.

| Término | Qué significa |
|---|---|
| Acción común | Acción compuesta de `actions/` que los repositorios llaman desde su CI, fijada por SHA, en lugar de copiar un script |
| Allowlist | Entrada de `gitleaks/allow/<repo>.toml` que silencia un falso positivo confirmado de un repositorio |
| Check central | El workflow reutilizable `repo-standards` de este repositorio, que llaman los demás repositorios |
| Cobertura que no baja | Comprobación que compara la cobertura del PR con la de la rama base por grupo y falla si una métrica baja (en inglés, `coverage-ratchet`) |
| gitleaks | Herramienta que busca secretos en el historial de un repositorio |
| Lockfile | Archivo que fija las versiones exactas de las dependencias (`pnpm-lock.yaml` o `package-lock.json`) |
| SHA fijado | Referencia a un commit de 40 caracteres, que impide que el código llamado cambie sin revisión |
| Verificador | La copia de `verify.py` y `standards/` que comprueba que un repositorio cumple el estándar |
| `VERSION` | El commit del hub del que sale la copia del verificador |

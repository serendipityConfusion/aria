# Bash builtins only. Keep the input's trailing newlines.
IFS= read -r -d '' text || :
printf '%s' "$text"

# Dari Router

The smallest managed-router example. One tier: Dari's selector automatically chooses between its models, paid for with Dari credits (`sources: [managed]`).

## Create

```bash
dari auth login
dari router apply ./router.yaml
```

Run `dari router models` to confirm the model IDs are available before creating the router.

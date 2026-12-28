def validate(cart):
    if not cart.items:
        raise ValueError("Empty cart")

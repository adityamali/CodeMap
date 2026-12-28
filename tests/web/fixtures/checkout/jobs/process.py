from app.checkout import checkout


def process(carts):
    return [checkout(cart) for cart in carts]

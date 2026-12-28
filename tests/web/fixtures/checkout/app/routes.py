from .checkout import checkout


def submit_order(cart):
    return checkout(cart)

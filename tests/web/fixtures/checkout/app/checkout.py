from .orders import Order
from .pricing import total_for
from .inventory import reserve
from .validation import validate


def checkout(cart):
    '''Create an order from a cart.'''
    validate(cart)
    total = total_for(cart.items)
    for item in cart.items:
        reserve(item)
    return Order(cart.customer_id, total)


def preview(cart):
    validate(cart)
    return total_for(cart.items)

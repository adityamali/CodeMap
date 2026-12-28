def total_for(items):
    return sum(item.price * item.quantity for item in items)

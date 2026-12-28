from app.checkout import checkout


def test_checkout(example_cart):
    assert checkout(example_cart).total == 1200

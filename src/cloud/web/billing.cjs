'use strict';

module.exports = function billingPanel({ byId, create, enhanceChoice, requestJson, feedback, uiIcon }) {
    const section = byId('account-billing');
    const panel = byId('billing-controls');
    const notice = byId('billing-notice');
    let busy = false;
    let state;
    const money = (price, seats) => new Intl.NumberFormat(undefined, {
        style: 'currency', currency: price.currency, currencyDisplay: 'code', minimumFractionDigits: 0
    }).format(price.amount * seats / 100);
    const paragraph = text => create('p', '', text);
    function button(label, action, style = 'quiet') {
        const node = create('button', style, label);
        node.type = 'button';
        node.onclick = () => { if (!busy) { action(); } };
        return node;
    }
    function field(name, input) {
        const label = create('label', 'billing-field', name);
        input.setAttribute('aria-label', name);
        label.append(input);
        panel.append(label);
        return input;
    }
    function choice(name, options) {
        const control = field(name, create('select'));
        for (const [key, label] of options) { control.add(new Option(label, key)); }
        enhanceChoice(control);
        return control;
    }
    function confirmAction(label, message, data) {
        const dialog = byId('billing-confirm');
        byId('billing-question').textContent = message;
        byId('billing-accept').textContent = label;
        dialog.returnValue = '';
        dialog.onclose = () => { if (dialog.returnValue === 'confirmed') { void load(data); } };
        dialog.showModal();
    }
    function checkout() {
        const currency = choice('Currency', [...new Set(state.prices.map(p => p.currency))].map(c => [c,c]));
        currency.closest('label').hidden = currency.length === 1;
        const product = choice('Subscription', state.prices.filter(p => p.currency === currency.value)
            .map(p => [p.code, p.tier + ' · ' + p.period]));
        const stepper = create('div', 'billing-stepper');
        const label = create('label', '', 'Seats, including you');
        label.htmlFor = 'billing-seats';
        const seats = create('input');
        seats.id = label.htmlFor;
        function step(delta) {
            const control = button('', () => {
                if (delta < 0) { seats.stepDown(); } else { seats.stepUp(); }
                update();
            });
            control.setAttribute('aria-label', delta < 0 ? 'Remove one seat' : 'Add one seat');
            control.append(uiIcon(delta < 0 ? 'minus' : 'plus'));
            return control;
        }
        const less = step(-1), more = step(1);
        stepper.append(label, less, seats, more);
        panel.append(stepper);
        Object.assign(seats, { type: 'number', min: 1, max: 100, step: 1, value: 1 });
        const total = create('strong');
        total.setAttribute('aria-live', 'polite');
        const detail = paragraph('');
        const pay = button('Continue to Razorpay', () => load({ action: 'checkout', code: product.value, seats: seats.valueAsNumber }), 'primary');
        panel.append(total, detail, pay);
        function update() {
            const price = state.prices.find(p => p.code === product.value);
            if (!price) { pay.disabled = true; return; }
            const team = price.tier === 'Team';
            seats.parentElement.hidden = !team;
            if (!team) { seats.value = 1; }
            const count = seats.valueAsNumber;
            less.disabled = count <= 1;
            more.disabled = count >= 100;
            pay.disabled = !seats.validity.valid || !Number.isInteger(count);
            total.textContent = pay.disabled ? 'Choose 1 to 100 seats' : money(price, count) + (price.period === 'monthly' ? ' per month' : ' per year');
            detail.textContent = (team ? (pay.disabled ? '' : count + ' × ' + money(price, 1) + ' per seat. ') +
                '100 repositories and 50,000 monthly context calls per seat, pooled.' :
                '25 repositories and 25,000 context calls per month.') + ' Recurring for up to 10 years. Cancel renewal in Settings. Review the total on Razorpay before paying.';
        }
        currency.onchange = () => {
            product.replaceChildren(...state.prices.filter(p => p.currency === currency.value)
                .map(p => new Option(p.tier + ' · ' + p.period, p.code)));
            update();
        };
        product.onchange = update;
        seats.oninput = update;
        update();
    }
    function render() {
        panel.replaceChildren();
        if (!state.enabled) {
            panel.append(paragraph('Free for individual users. Heavy users and large teams can contact us for pricing.'));
            return;
        }
        const sub = state.subscription;
        const open = sub && !['completed', 'cancelled', 'expired'].includes(sub.status);
        panel.append(create('h3', '', state.tier + (state.own ? '' : ' · Member')));
        for (const [name, current, max] of [['Hosted repositories', state.connected, state.repositories],
            ['Context calls this month', state.used, state.requests]]) {
            const meter = create('meter');
            meter.max = max; meter.value = current; meter.high = Math.ceil(max * .8); meter.optimum = 0;
            meter.setAttribute('aria-label', name);
            panel.append(paragraph(name + ' · ' + current.toLocaleString() + ' / ' + max.toLocaleString()), meter);
            if (current >= max * .8) { panel.append(paragraph(current >= max ? 'Limit reached' : 'Approaching limit')); }
        }
        panel.append(paragraph('Context usage resets on the first of each month at 00:00 UTC.'));
        if (!state.own || state.linked) {
            if (state.linked && state.own) { panel.append(paragraph('Your team subscription is inactive. Leave to start your own plan.')); }
            panel.append(button('Leave team', () => confirmAction('Leave team', 'Leave the shared plan and return to your individual limits?', { action: 'leave' })));
            return;
        }
        if (open) {
            const plan = state.prices.find(p => p.code === sub.code);
            panel.append(paragraph((plan ? plan.tier + ' · ' + money(plan, sub.seats) + ' ' + plan.period : sub.code) +
                ' · ' + sub.status + (sub.cancelling ? ' · Renewal cancelled' : '')));
            if (sub.end) { panel.append(paragraph('Current period ends ' + new Date(sub.end).toLocaleDateString())); }
            if (sub.status === 'creating' && sub.expiresAt) {
                panel.append(paragraph('Payment setup is pending. Refresh after ' + new Date(sub.expiresAt + 60000).toLocaleString() + ' or contact support.'));
            }
            if (sub.status === 'created') {
                panel.append(button('Resume Razorpay checkout', () => load({ action: 'checkout', code: sub.code, seats: sub.seats }), 'primary'));
            }
            panel.append(button('Refresh payment status', () => load({ action: 'refresh' })));
            if (sub.id && !sub.cancelling) {
                const active = sub.status === 'active';
                const label = active ? 'Cancel renewal' : 'Cancel subscription';
                panel.append(button(label, () => confirmAction(label, active ?
                    'Stop future payments at the end of this billing period?' : 'Cancel this Razorpay subscription immediately?',
                { action: 'cancel', subscription: sub.id })));
            }
        } else {
            checkout();
            const invite = field('Join a team', create('input'));
            invite.placeholder = 'One-time invitation code';
            invite.autocomplete = 'off';
            panel.append(button('Join team', () => load({ action: 'join', invite: invite.value.trim() })));
        }
        if (state.tier === 'Team') {
            panel.append(paragraph('Seats · ' + (1 + state.members.length) + ' / ' + state.seats + ' including you. Seats share usage only. GitHub controls repository access.'));
            for (const member of state.members) {
                panel.append(button('Remove member ' + member.slice(0, 10), () =>
                    confirmAction('Remove seat', 'Remove this member from the shared plan? Billing quantity stays the same.', { action: 'remove', member })));
            }
            if (state.members.length + 1 < state.seats) {
                panel.append(button('Create invitation', () => load({ action: 'invite' })));
                if (state.invite) {
                    const code = field('One use · expires in 24 hours', create('input'));
                    code.readOnly = true; code.value = state.invite; code.onclick = () => code.select();
                    panel.append(paragraph('Share privately. Creating another invitation replaces this one.'));
                }
            }
        }
    }
    async function load(data) {
        if (busy) { return; }
        section.hidden = false;
        busy = true; panel.inert = true;
        feedback(notice, data ? 'Updating billing…' : 'Loading billing…', 'progress');
        try {
            state = await requestJson('/billing/account', {}, data ? { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(data) } : {});
            if (state.url) {
                const url = new URL(state.url);
                if (url.origin !== 'https://rzp.io' || url.username || url.password) { throw new Error('Invalid checkout destination.'); }
                location.assign(url.href);
                return;
            }
            render();
            feedback(notice, data ? 'Billing updated.' : '', 'success');
        } catch (error) {
            feedback(notice, error.message, 'error');
            if (!state) { panel.replaceChildren(button('Try again', () => load())); }
        } finally { busy = false; panel.inert = false; }
    }
    window.addEventListener('pageshow', event => { if (event.persisted && !section.hidden) { void load(); } });
    return load;
};

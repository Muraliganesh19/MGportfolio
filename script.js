// Entry Curtain — same opening animation as the CV and portfolio pages.
// Removed once played (an orientation flip would otherwise switch its animation and replay it).
function dropAfterPlay(el) {
    const drop = () => el.remove();
    el.addEventListener('animationend', drop, { once: true });
    setTimeout(drop, 1500);
}
const entryCurtain = document.querySelector('.page-curtain');
if (entryCurtain) dropAfterPlay(entryCurtain);

// Transition Curtain
const buttons = document.querySelectorAll('.button');
const curtain = document.querySelector('.page-transition');

// Coming back with the browser's Back button restores this page from the
// back/forward cache exactly as it was left: still covered by the exit curtain.
// Reset that instantly and replay the opening animation instead.
window.addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    curtain.style.transition = 'none';
    curtain.classList.remove('active', 'to-left', 'to-right');
    void curtain.offsetWidth; // apply the reset before re-enabling transitions
    curtain.style.transition = '';
    const replay = document.createElement('div');
    replay.className = 'page-curtain';
    replay.setAttribute('aria-hidden', 'true');
    document.body.appendChild(replay);
    dropAfterPlay(replay);
});

buttons.forEach(button => {
    button.addEventListener('click', function (e) {
        e.preventDefault();

        const target = this.getAttribute('href');

            // Reset classes
        curtain.classList.remove('to-left', 'to-right');

            // Detect which button
        if (target.includes('cv')) {
            curtain.classList.add('to-left');
        } else {
            curtain.classList.add('to-right');
        }

        // Start animation
        requestAnimationFrame(() => {
            curtain.classList.add('active');
        });

            setTimeout(() => {
            window.location.href = target;
        }, 850);
    });
});

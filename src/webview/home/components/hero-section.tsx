import styles from '../style.module.css';
import { LogoMark } from './icons';

export function HeroSection() {
	return (
		<section className={styles.heroSection} aria-labelledby="home-hero-title">
			<div className={styles.heroLogoWrap}>
				<LogoMark className={styles.heroLogo} />
			</div>
			<div className={styles.heroTextBlock}>
				<h1 id="home-hero-title" className={styles.heroTitle}>
					我能为你做什么
				</h1>
			</div>
		</section>
	);
}
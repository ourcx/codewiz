type FormFieldProps = {
	label: string;
	description?: string;
	children: React.ReactNode;
};

import styles from './style.module.css';

export function FormField({ label, description, children }: FormFieldProps) {
	return (
		<label className={styles.formField}>
			<span className={styles.fieldLabel}>{label}</span>
			{children}
			{description ? <span className={styles.fieldHint}>{description}</span> : null}
		</label>
	);
}
